package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Web aggregates (#198, decision 0019): each closed UTC day of Umami's raw
// events becomes counts in the stellytics database, with no visitor or session
// ID, and only then may the raw events be deleted.
//
// The queries repeat the ones of Umami 3.4.1 (src/queries/sql, tag v3.4.1)
// without filters and grouped by website, so that a day gives the same numbers
// as its API: getWebsiteStats (/stats), getPageviewStats and getSessionStats
// (/pageviews), getPageviewMetrics, getSessionMetrics and getEventMetrics
// (/metrics) and getEventDataValues (/event-data/values). TestE2EWebParity
// compares both on the real Umami; check it when upgrading the version.
// Event types: 2 is a custom event and 5 a performance sample; the others
// count as page views.

// webCloseDelay is how long after midnight UTC a day is taken as closed, so
// that events still being written when it ended are in.
const webCloseDelay = 5 * time.Minute

// webAggregateMonths is how long the aggregates are kept, the same as
// api_metric_1h and api_metric_1d (migration 0005).
const webAggregateMonths = 25

type webDayRow struct {
	Website                                        string
	Pageviews, Visitors, Visits, Bounces, Duration int64
}

type webHourRow struct {
	Website             string
	Hour                time.Time
	Pageviews, Visitors int64
}

type webDimensionRow struct {
	Website, Dimension, Value string
	Count                     int64
}

// webDay holds the aggregates of every website in one UTC day.
type webDay struct {
	Days       []webDayRow
	Hours      []webHourRow
	Dimensions []webDimensionRow
}

const webDaySQL = `
	SELECT website_id::text, sum(c)::bigint, count(DISTINCT session_id), count(DISTINCT visit_id),
	       count(*) FILTER (WHERE c = 1 AND NOT custom),
	       coalesce(sum(floor(extract(epoch FROM max_time - min_time))), 0)::bigint
	FROM (
		SELECT website_id, session_id, visit_id,
		       count(*) FILTER (WHERE event_type <> 2) AS c,
		       min(created_at) FILTER (WHERE event_type <> 2) AS min_time,
		       max(created_at) FILTER (WHERE event_type <> 2) AS max_time,
		       bool_or(event_type = 2) AS custom
		FROM website_event
		WHERE created_at >= $1 AND created_at < $2 AND event_type <> 5
		GROUP BY 1, 2, 3
	) v
	WHERE c > 0
	GROUP BY 1 ORDER BY 1`

const webHourSQL = `
	SELECT website_id::text, date_trunc('hour', created_at, 'UTC'), count(*), count(DISTINCT session_id)
	FROM website_event
	WHERE created_at >= $1 AND created_at < $2 AND event_type NOT IN (2, 5)
	GROUP BY 1, 2 ORDER BY 1, 2`

const webDimensionSQL = `
	SELECT website_id::text, 'referrer', referrer_domain::text, count(DISTINCT session_id)
	FROM website_event
	WHERE created_at >= $1 AND created_at < $2 AND event_type NOT IN (2, 5)
	  AND referrer_domain <> '' AND referrer_domain <> regexp_replace(hostname, '^www.', '')
	GROUP BY 1, 3
	UNION ALL
	SELECT e.website_id::text, d.dimension, d.value, count(DISTINCT e.session_id)
	FROM website_event e
	JOIN session s ON s.session_id = e.session_id AND s.website_id = e.website_id
	CROSS JOIN LATERAL (VALUES ('country', s.country::text), ('device', s.device::text), ('browser', s.browser::text))
		AS d(dimension, value)
	WHERE e.created_at >= $1 AND e.created_at < $2 AND e.event_type NOT IN (2, 5) AND d.value <> ''
	GROUP BY 1, 2, 3
	UNION ALL
	SELECT website_id::text, 'event', event_name::text, count(*)
	FROM website_event
	WHERE created_at >= $1 AND created_at < $2 AND event_type = 2 AND event_name IS NOT NULL
	GROUP BY 1, 3
	UNION ALL
	SELECT e.website_id::text, 'wallet', d.string_value::text, count(*)
	FROM event_data d
	JOIN website_event e ON e.event_id = d.website_event_id AND e.website_id = d.website_id
	WHERE e.created_at >= $1 AND e.created_at < $2 AND e.event_type = 2 AND e.event_name = 'wallet_selected'
	  AND d.data_key = 'wallet' AND d.string_value IS NOT NULL
	GROUP BY 1, 3`

// readWebDay computes the aggregates of one UTC day from Umami's raw events,
// in a single snapshot.
func readWebDay(ctx context.Context, umami *pgxpool.Pool, day time.Time) (webDay, error) {
	var d webDay
	from, to := day, day.AddDate(0, 0, 1)
	err := pgx.BeginTxFunc(ctx, umami, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly},
		func(tx pgx.Tx) (err error) {
			if d.Days, err = collect[webDayRow](ctx, tx, webDaySQL, from, to); err != nil {
				return err
			}
			if d.Hours, err = collect[webHourRow](ctx, tx, webHourSQL, from, to); err != nil {
				return err
			}
			d.Dimensions, err = collect[webDimensionRow](ctx, tx, webDimensionSQL, from, to)
			return err
		})
	d.normalize()
	return d, err
}

type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func collect[T any](ctx context.Context, q querier, sql string, args ...any) ([]T, error) {
	rows, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[T])
}

// normalize puts the rows in a fixed order and the hours in UTC, so that two
// readings of the same day can be compared.
func (d *webDay) normalize() {
	for i := range d.Hours {
		d.Hours[i].Hour = d.Hours[i].Hour.UTC()
	}
	slices.SortFunc(d.Days, func(a, b webDayRow) int { return cmp.Compare(a.Website, b.Website) })
	slices.SortFunc(d.Hours, func(a, b webHourRow) int {
		return cmp.Or(cmp.Compare(a.Website, b.Website), a.Hour.Compare(b.Hour))
	})
	slices.SortFunc(d.Dimensions, func(a, b webDimensionRow) int {
		return cmp.Or(cmp.Compare(a.Website, b.Website), cmp.Compare(a.Dimension, b.Dimension), cmp.Compare(a.Value, b.Value))
	})
}

// onlyWebsites drops the rows of websites outside the set.
func (d *webDay) onlyWebsites(known func(website string) bool) {
	d.Days = slices.DeleteFunc(d.Days, func(r webDayRow) bool { return !known(r.Website) })
	d.Hours = slices.DeleteFunc(d.Hours, func(r webHourRow) bool { return !known(r.Website) })
	d.Dimensions = slices.DeleteFunc(d.Dimensions, func(r webDimensionRow) bool { return !known(r.Website) })
}

type webSite struct{ ID, TenantID, Website string }

func sitesByWebsite(ctx context.Context, q querier, lock string) (map[string]webSite, error) {
	sites, err := collect[webSite](ctx, q, "SELECT id::text, tenant_id::text, umami_website_id::text FROM site "+lock)
	if err != nil {
		return nil, err
	}
	m := make(map[string]webSite, len(sites))
	for _, s := range sites {
		m[s.Website] = s
	}
	return m, nil
}

func utcDay(t time.Time) time.Time {
	y, m, d := t.UTC().Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// compactedThrough returns the latest compacted day, or nil when there is none.
func compactedThrough(ctx context.Context, pool *pgxpool.Pool) (*time.Time, error) {
	var day *time.Time
	err := pool.QueryRow(ctx, "SELECT max(day) FROM web_metric_compaction").Scan(&day)
	return day, err
}

// compactWeb compacts every closed UTC day after the latest compacted one, in
// order and without gaps. The first run starts at the oldest raw event, which
// is the backfill of what Umami already holds. It stops at the first error:
// the days already written stay, and the next run continues from there. It
// returns the number of days compacted.
func compactWeb(ctx context.Context, pool, umami *pgxpool.Pool, now time.Time) (int, error) {
	last := utcDay(now.Add(-webCloseDelay)).AddDate(0, 0, -1)
	done, err := compactedThrough(ctx, pool)
	if err != nil {
		return 0, err
	}
	day := last
	if done != nil {
		day = done.AddDate(0, 0, 1)
	} else {
		var oldest *time.Time
		if err := umami.QueryRow(ctx, "SELECT min(created_at) FROM website_event").Scan(&oldest); err != nil {
			return 0, err
		}
		if oldest != nil && oldest.Before(last) {
			day = utcDay(*oldest)
		}
	}
	n := 0
	for ; !day.After(last); day = day.AddDate(0, 0, 1) {
		if err := compactWebDay(ctx, pool, umami, day); err != nil {
			return n, fmt.Errorf("%s: %w", day.Format(time.DateOnly), err)
		}
		n++
	}
	return n, nil
}

// compactWebDay writes one day's aggregates and its marker in one transaction.
// A day that already has the marker is left as it is.
func compactWebDay(ctx context.Context, pool, umami *pgxpool.Pool, day time.Time) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "INSERT INTO web_metric_compaction (day) VALUES ($1) ON CONFLICT DO NOTHING", day)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
		// The lock makes a project erasure wait for this transaction, so its
		// cascade also takes the rows written here.
		sites, err := sitesByWebsite(ctx, tx, "FOR KEY SHARE")
		if err != nil {
			return err
		}
		d, err := readWebDay(ctx, umami, day)
		if err != nil {
			return fmt.Errorf("umami: %w", err)
		}
		// A website without a site row (erased meanwhile) has nobody to show it to.
		d.onlyWebsites(func(w string) bool { _, ok := sites[w]; return ok })

		_, err = tx.CopyFrom(ctx, pgx.Identifier{"web_metric_day"},
			[]string{"site_id", "tenant_id", "day", "pageviews", "visitors", "visits", "bounces", "totaltime"},
			pgx.CopyFromSlice(len(d.Days), func(i int) ([]any, error) {
				r := d.Days[i]
				s := sites[r.Website]
				return []any{s.ID, s.TenantID, day, r.Pageviews, r.Visitors, r.Visits, r.Bounces, r.Duration}, nil
			}))
		if err != nil {
			return err
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"web_metric_hour"},
			[]string{"site_id", "tenant_id", "hour", "pageviews", "visitors"},
			pgx.CopyFromSlice(len(d.Hours), func(i int) ([]any, error) {
				r := d.Hours[i]
				s := sites[r.Website]
				return []any{s.ID, s.TenantID, r.Hour, r.Pageviews, r.Visitors}, nil
			}))
		if err != nil {
			return err
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"web_metric_dimension"},
			[]string{"site_id", "tenant_id", "day", "dimension", "value", "count"},
			pgx.CopyFromSlice(len(d.Dimensions), func(i int) ([]any, error) {
				r := d.Dimensions[i]
				s := sites[r.Website]
				return []any{s.ID, s.TenantID, day, r.Dimension, r.Value, r.Count}, nil
			}))
		return err
	})
}

// dropWebAggregates applies the retention of the aggregates. The markers stay:
// they say up to which day the portal reads the aggregates.
func dropWebAggregates(ctx context.Context, pool *pgxpool.Pool, now time.Time) error {
	before := utcDay(now).AddDate(0, -webAggregateMonths, 0)
	for _, sql := range []string{
		"DELETE FROM web_metric_day WHERE day < $1",
		"DELETE FROM web_metric_hour WHERE hour < $1",
		"DELETE FROM web_metric_dimension WHERE day < $1",
	} {
		if _, err := pool.Exec(ctx, sql, before); err != nil {
			return err
		}
	}
	return nil
}

// rawCutoff tells from which instant the raw events are kept: whole UTC days,
// `days` before today, and never past the first day without aggregates. The
// zero time means that nothing may be deleted.
func rawCutoff(now time.Time, days int, through *time.Time) time.Time {
	if through == nil {
		return time.Time{}
	}
	cutoff := utcDay(now).AddDate(0, 0, -days)
	if next := through.AddDate(0, 0, 1); next.Before(cutoff) {
		return next
	}
	return cutoff
}

// maintainWeb runs the web part of one run: compaction, retention of the
// aggregates and, unless days is 0, deletion of the raw events already compacted.
func maintainWeb(ctx context.Context, log *slog.Logger, pool, umami *pgxpool.Pool, days int, now time.Time) error {
	n, err := compactWeb(ctx, pool, umami, now)
	if n > 0 {
		log.Info("web days compacted", "days", n)
	}
	// A failure does not stop the deletion of what is already compacted.
	errs := []error{}
	if err != nil {
		errs = append(errs, fmt.Errorf("web compaction: %w", err))
	}
	if err := dropWebAggregates(ctx, pool, now); err != nil {
		errs = append(errs, fmt.Errorf("web aggregate retention: %w", err))
	}
	if days > 0 {
		through, err := compactedThrough(ctx, pool)
		if err != nil {
			return errors.Join(append(errs, err)...)
		}
		if cutoff := rawCutoff(now, days, through); !cutoff.IsZero() {
			events, sessions, err := pruneUmami(ctx, umami, cutoff)
			if err != nil {
				errs = append(errs, fmt.Errorf("Umami retention: %w", err))
			} else {
				log.Info("Umami retention finished", "events", events, "sessions", sessions)
			}
		}
	}
	return errors.Join(errs...)
}

// checkWeb recomputes every compacted day whose raw events are still in Umami
// and compares it with what is stored. It changes nothing. Run it before
// shortening UMAMI_RETENTION_DAYS (docs/umami.md). It returns the days checked
// and the ones that differ.
func checkWeb(ctx context.Context, pool, umami *pgxpool.Pool) (checked int, differ []string, err error) {
	var oldest *time.Time
	if err := umami.QueryRow(ctx, "SELECT min(created_at) FROM website_event").Scan(&oldest); err != nil {
		return 0, nil, err
	}
	if oldest == nil {
		return 0, nil, nil
	}
	rows, err := pool.Query(ctx, "SELECT day FROM web_metric_compaction WHERE day >= $1 ORDER BY day", utcDay(*oldest))
	if err != nil {
		return 0, nil, err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return 0, nil, err
	}
	sites, err := sitesByWebsite(ctx, pool, "")
	if err != nil {
		return 0, nil, err
	}
	for _, day := range days {
		raw, err := readWebDay(ctx, umami, day)
		if err != nil {
			return checked, differ, err
		}
		raw.onlyWebsites(func(w string) bool { _, ok := sites[w]; return ok })
		stored, err := storedWebDay(ctx, pool, day)
		if err != nil {
			return checked, differ, err
		}
		checked++
		if !slices.Equal(raw.Days, stored.Days) || !slices.Equal(raw.Hours, stored.Hours) ||
			!slices.Equal(raw.Dimensions, stored.Dimensions) {
			differ = append(differ, day.Format(time.DateOnly))
		}
	}
	return checked, differ, nil
}

func storedWebDay(ctx context.Context, pool *pgxpool.Pool, day time.Time) (d webDay, err error) {
	if d.Days, err = collect[webDayRow](ctx, pool, `SELECT s.umami_website_id::text, m.pageviews, m.visitors, m.visits, m.bounces, m.totaltime
		FROM web_metric_day m JOIN site s ON s.id = m.site_id WHERE m.day = $1`, day); err != nil {
		return d, err
	}
	if d.Hours, err = collect[webHourRow](ctx, pool, `SELECT s.umami_website_id::text, m.hour, m.pageviews, m.visitors
		FROM web_metric_hour m JOIN site s ON s.id = m.site_id WHERE m.hour >= $1 AND m.hour < $2`, day, day.AddDate(0, 0, 1)); err != nil {
		return d, err
	}
	d.Dimensions, err = collect[webDimensionRow](ctx, pool, `SELECT s.umami_website_id::text, m.dimension, m.value, m.count
		FROM web_metric_dimension m JOIN site s ON s.id = m.site_id WHERE m.day = $1`, day)
	d.normalize()
	return d, err
}
