package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/romulospl/stellytics/services/internal/pgtest"
)

func TestRawCutoff(t *testing.T) {
	now := time.Date(2026, 12, 15, 10, 30, 0, 0, time.UTC)
	day := func(d int) *time.Time {
		v := time.Date(2026, 12, d, 0, 0, 0, 0, time.UTC)
		return &v
	}
	if got := rawCutoff(now, 7, nil); !got.IsZero() {
		t.Errorf("nothing compacted: cutoff = %s, want none", got)
	}
	if got := rawCutoff(now, 7, day(14)); !got.Equal(*day(8)) {
		t.Errorf("up to date: cutoff = %s, want December 8", got)
	}
	// Compaction stopped on December 3: the raw events of the 4th onwards stay.
	if got := rawCutoff(now, 7, day(3)); !got.Equal(*day(4)) {
		t.Errorf("late compaction: cutoff = %s, want December 4", got)
	}
}

type fixture struct {
	t                *testing.T
	pool, umami      *pgxpool.Pool
	tenant, site     string
	website, unknown string
}

func newFixture(t *testing.T) *fixture {
	umami := umamiTestDB(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, pgtest.Database(t, os.Getenv("DATABASE_URL")))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	f := &fixture{t: t, pool: pool, umami: umami, tenant: pgtest.NewUUID(t), site: pgtest.NewUUID(t),
		website: pgtest.NewUUID(t), unknown: pgtest.NewUUID(t)}
	f.exec(pool, "INSERT INTO tenant (id, name, slug) VALUES ($1::uuid, 'Web', 'web-' || $1)", f.tenant)
	f.exec(pool, "INSERT INTO site (id, tenant_id, name, domain, umami_website_id) VALUES ($1, $2, 'Docs', 'docs.example', $3)",
		f.site, f.tenant, f.website)
	return f
}

func (f *fixture) exec(pool *pgxpool.Pool, sql string, args ...any) {
	f.t.Helper()
	if _, err := pool.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) count(sql string, args ...any) (n int64) {
	f.t.Helper()
	if err := f.pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *fixture) session(website string, at time.Time, country, device, browser string) string {
	id := pgtest.NewUUID(f.t)
	f.exec(f.umami, "INSERT INTO session (session_id, website_id, country, device, browser, created_at) VALUES ($1, $2, nullif($3, ''), $4, $5, $6)",
		id, website, country, device, browser, at)
	return id
}

func (f *fixture) event(website, session, visit string, at time.Time, eventType int, name, referrer string) string {
	id := pgtest.NewUUID(f.t)
	f.exec(f.umami, `INSERT INTO website_event (event_id, website_id, session_id, visit_id, created_at, event_type, event_name, referrer_domain, hostname)
		VALUES ($1, $2, $3, $4, $5, $6, nullif($7, ''), nullif($8, ''), 'www.docs.example')`,
		id, website, session, visit, at, eventType, name, referrer)
	return id
}

// Compaction (#198) with the expected numbers worked out by hand from Umami's
// definitions; TestE2EWebParity compares them with the real Umami.
func TestCompactWeb(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	day := time.Date(2026, 12, 12, 0, 0, 0, 0, time.UTC)
	at := func(h, m, s int) time.Time {
		return day.Add(time.Duration(h)*time.Hour + time.Duration(m)*time.Minute + time.Duration(s)*time.Second)
	}
	visit := func() string { return pgtest.NewUUID(t) }

	// Visitor 1: a visit of two pages (90 s) and, hours later, a bounce.
	s1, v1 := f.session(f.website, at(9, 0, 0), "BR", "laptop", "chrome"), visit()
	f.event(f.website, s1, v1, at(9, 0, 0), 1, "", "github.com")
	f.event(f.website, s1, v1, at(9, 1, 30), 1, "", "docs.example") // own domain: not a referrer
	f.event(f.website, s1, visit(), at(13, 0, 0), 1, "", "")
	// Visitor 2: one page and a wallet selection, so not a bounce. First and last instant of the day.
	s2, v2 := f.session(f.website, at(0, 0, 0), "", "mobile", "ios"), visit()
	f.event(f.website, s2, v2, at(0, 0, 0), 1, "", "github.com")
	wallet := f.event(f.website, s2, v2, day.AddDate(0, 0, 1).Add(-time.Microsecond), 2, "wallet_selected", "")
	f.exec(f.umami, "INSERT INTO event_data (website_id, website_event_id, data_key, string_value, created_at) VALUES ($1, $2, 'wallet', 'xbull', $3)",
		f.website, wallet, at(23, 59, 59))
	// Visitor 3: a custom event only: counted as an event, not as a visitor.
	s3 := f.session(f.website, at(5, 0, 0), "US", "desktop", "firefox")
	f.event(f.website, s3, visit(), at(5, 0, 0), 2, "signup", "")
	// Performance sample, next day (compacted too), today (open) and a website the portal does not know.
	f.event(f.website, s1, v1, at(9, 2, 0), 5, "", "")
	f.event(f.website, s1, visit(), day.AddDate(0, 0, 1), 1, "", "")
	f.event(f.website, s1, visit(), now.Add(-time.Hour), 1, "", "")
	f.event(f.unknown, f.session(f.unknown, at(1, 0, 0), "BR", "laptop", "chrome"), visit(), at(1, 0, 0), 1, "", "")

	n, err := compactWeb(ctx, f.pool, f.umami, now)
	if err != nil || n != 3 {
		t.Fatalf("compactWeb = %d, %v; want the 3 closed days from December 12 to 14", n, err)
	}
	got, err := storedWebDay(ctx, f.pool, day)
	if err != nil {
		t.Fatal(err)
	}
	w := f.website
	wantDays := []webDayRow{{Website: w, Pageviews: 4, Visitors: 2, Visits: 3, Bounces: 1, Duration: 90}}
	wantHours := []webHourRow{{w, at(0, 0, 0), 1, 1}, {w, at(9, 0, 0), 2, 1}, {w, at(13, 0, 0), 1, 1}}
	wantDimensions := []webDimensionRow{
		{w, "browser", "chrome", 1}, {w, "browser", "ios", 1},
		{w, "country", "BR", 1},
		{w, "device", "laptop", 1}, {w, "device", "mobile", 1},
		{w, "event", "signup", 1}, {w, "event", "wallet_selected", 1},
		{w, "referrer", "github.com", 2},
		{w, "wallet", "xbull", 1},
	}
	if !slices.Equal(got.Days, wantDays) {
		t.Errorf("days = %+v\nwant   %+v", got.Days, wantDays)
	}
	if !slices.Equal(got.Hours, wantHours) {
		t.Errorf("hours = %+v\nwant    %+v", got.Hours, wantHours)
	}
	if !slices.Equal(got.Dimensions, wantDimensions) {
		t.Errorf("dimensions = %+v\nwant         %+v", got.Dimensions, wantDimensions)
	}
	if n := f.count("SELECT count(*) FROM web_metric_day WHERE day >= '2026-12-15'"); n != 0 {
		t.Error("the open day was compacted")
	}

	// Running again changes nothing, even after the raw events are gone.
	if checked, differ, err := checkWeb(ctx, f.pool, f.umami); err != nil || checked != 3 || len(differ) != 0 {
		t.Errorf("checkWeb = %d, %v, %v; want 3 equal days", checked, differ, err)
	}
	f.exec(f.umami, "DELETE FROM website_event WHERE created_at < $1", day.AddDate(0, 0, 1))
	if n, err := compactWeb(ctx, f.pool, f.umami, now); err != nil || n != 0 {
		t.Errorf("second run = %d, %v; want nothing to do", n, err)
	}
	if err := compactWebDay(ctx, f.pool, f.umami, day); err != nil {
		t.Fatal(err)
	}
	if again, err := storedWebDay(ctx, f.pool, day); err != nil || !slices.Equal(again.Days, wantDays) || !slices.Equal(again.Dimensions, wantDimensions) {
		t.Errorf("the day changed when compacted again: %+v, %v", again, err)
	}

	// checkWeb reports a day that differs from the raw events.
	f.exec(f.pool, "UPDATE web_metric_day SET pageviews = pageviews + 1 WHERE day = '2026-12-13'")
	if _, differ, err := checkWeb(ctx, f.pool, f.umami); err != nil || !slices.Equal(differ, []string{"2026-12-13"}) {
		t.Errorf("checkWeb = %v, %v; want December 13", differ, err)
	}

	// Deleting the site takes its aggregates, whoever deletes it.
	f.exec(f.pool, "DELETE FROM site WHERE id = $1", f.site)
	for _, table := range []string{"web_metric_day", "web_metric_hour", "web_metric_dimension"} {
		if n := f.count("SELECT count(*) FROM "+table+" WHERE tenant_id = $1", f.tenant); n != 0 {
			t.Errorf("%s: %d rows left after the site was deleted", table, n)
		}
	}
}

// A day still open a few minutes after midnight, an install with no events and
// the retention of both sides.
func TestMaintainWeb(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	midnight := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)

	if err := maintainWeb(ctx, log, f.pool, f.umami, 7, midnight.Add(2*time.Minute)); err != nil {
		t.Fatal(err)
	}
	through, err := compactedThrough(ctx, f.pool)
	if err != nil || through == nil || !through.Equal(midnight.AddDate(0, 0, -2)) {
		t.Fatalf("2 min after midnight: compacted through %v, %v; want December 13", through, err)
	}

	// The job was stopped for 20 days: it catches up before deleting anything.
	now := midnight.AddDate(0, 0, 20).Add(time.Hour)
	for d := 0; d < 20; d++ {
		at := midnight.AddDate(0, 0, d).Add(12 * time.Hour)
		f.event(f.website, f.session(f.website, at, "BR", "laptop", "chrome"), pgtest.NewUUID(t), at, 1, "", "")
	}
	f.exec(f.pool, `INSERT INTO web_metric_day VALUES ($1, $2, '2024-11-30', 1, 1, 1, 1, 0), ($1, $2, '2024-12-31', 1, 1, 1, 1, 0)`, f.site, f.tenant)
	if err := maintainWeb(ctx, log, f.pool, f.umami, 7, now); err != nil {
		t.Fatal(err)
	}
	if n := f.count("SELECT sum(pageviews) FROM web_metric_day WHERE day >= '2026-12-15'"); n != 20 {
		t.Errorf("aggregated page views = %d, want 20", n)
	}
	var raw int
	if err := f.umami.QueryRow(ctx, "SELECT count(*) FROM website_event").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if raw != 7 {
		t.Errorf("raw events = %d, want the last 7 closed days", raw)
	}
	// 25 months before January 4, 2027: only November 30, 2024 is out.
	if n := f.count("SELECT count(*) FROM web_metric_day WHERE day < '2026-01-01'"); n != 1 {
		t.Errorf("old aggregates = %d, want 1 (25 months)", n)
	}

	// Compaction failing: nothing not yet compacted is deleted.
	f.exec(f.pool, "ALTER TABLE web_metric_dimension RENAME TO hidden")
	at := now.Add(time.Hour)
	f.event(f.website, f.session(f.website, at, "BR", "laptop", "chrome"), pgtest.NewUUID(t), at, 1, "", "")
	if err := maintainWeb(ctx, log, f.pool, f.umami, 7, now.AddDate(0, 0, 60)); err == nil {
		t.Error("a failed compaction should return an error")
	}
	if err := f.umami.QueryRow(ctx, "SELECT count(*) FROM website_event").Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if raw != 1 {
		t.Errorf("raw events = %d, want the one not compacted", raw)
	}
}
