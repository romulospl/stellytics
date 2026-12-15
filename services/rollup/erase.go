package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Erasure of one visitor's data (RFP 3.2, docs/privacy.md section 7.3).
//
// Nothing stored says who a visitor is, so the only way to find them is a
// value that the site itself sent and the visitor knows: a page path with
// their name, an event property. rollup -erase-visitor looks for that value in
// the raw events of one project and deletes the whole sessions that contain
// it: a session is one visitor on one UTC day, so the rest of that visit goes
// too. It also deletes the statistics named after the value (a custom event, a
// referrer domain or a wallet), which would otherwise keep it for good. The
// other counts stay: they hold no visitor.
//
// It runs here because this is the only service that reaches both databases.
// operator.sh erase-visitor calls it.

// eraseQuery is the value in the forms it can take in each column.
type eraseQuery struct {
	Text   string   // lower case, as typed
	Paths  []string // "/a/b/", to match whole segments only
	Params []string // "=value&", in the encodings of a query string
	Number *float64 // event properties may be numbers
}

func newEraseQuery(value string) (eraseQuery, error) {
	value = strings.TrimSpace(value)
	if strings.ContainsRune(value, 0) || !utf8.ValidString(value) {
		return eraseQuery{}, errors.New("the value has an invalid character")
	}
	// A path copied from the address bar comes percent-encoded.
	if decoded, err := url.PathUnescape(value); err == nil && utf8.ValidString(decoded) && !strings.ContainsRune(decoded, 0) {
		value = decoded
	}
	q := eraseQuery{Text: strings.ToLower(value)}
	if strings.Trim(pathSeparators.Replace(value), "/ ") == "" {
		return eraseQuery{}, errors.New("give a value that identifies the visitor, such as /profile/maria")
	}
	add := func(list *[]string, form string) {
		if form = strings.ToLower(form); !slices.Contains(*list, form) {
			*list = append(*list, form)
		}
	}
	// Umami decodes paths with decodeURI, which leaves the reserved characters
	// encoded when the page had them so: maria@x.org may be maria%40x.org.
	for _, form := range []string{value, reservedEncoded.Replace(value)} {
		add(&q.Paths, "/"+strings.Trim(pathSeparators.Replace(form), "/")+"/")
	}
	for _, form := range []string{value, url.QueryEscape(value), url.PathEscape(value)} {
		add(&q.Params, "="+form+"&")
	}
	if n, err := strconv.ParseFloat(q.Text, 64); err == nil && n > -1e15 && n < 1e15 {
		q.Number = &n
	}
	return q, nil
}

// Umami stores the fragment with the path.
var (
	pathSeparators  = strings.NewReplacer("?", "/", "#", "/")
	reservedEncoded = strings.NewReplacer(";", "%3b", ":", "%3a", "@", "%40", "&", "%26", "=", "%3d", "+", "%2b", "$", "%24", ",", "%2c")
)

// The columns of Umami 3.4.1 that can hold what a site sent. The script sends
// no query string since v1.7.0, but older versions do.
const eraseMatchSQL = `
	SELECT DISTINCT e.session_id, e.website_id
	FROM website_event e
	WHERE e.website_id = ANY($1::uuid[]) AND (
		EXISTS (SELECT 1 FROM unnest($3::text[]) p
			WHERE strpos('/' || translate(lower(e.url_path), '?#', '//') || '/', p) > 0
			   OR strpos('/' || translate(lower(e.referrer_path), '?#', '//') || '/', p) > 0)
		OR EXISTS (SELECT 1 FROM unnest($4::text[]) p
			WHERE strpos(lower(e.url_query) || '&', p) > 0 OR strpos(lower(e.referrer_query) || '&', p) > 0)
		OR $2 IN (lower(e.event_name), lower(e.referrer_domain), lower(e.page_title), lower(e.tag),
			lower(e.utm_source), lower(e.utm_medium), lower(e.utm_campaign), lower(e.utm_content), lower(e.utm_term))
		OR EXISTS (SELECT 1 FROM event_data d
			WHERE d.website_event_id = e.event_id AND d.website_id = e.website_id
			  AND (lower(d.string_value) = $2 OR d.number_value = $5::float8::numeric
			       OR EXISTS (SELECT 1 FROM unnest($3::text[]) p
			           WHERE strpos('/' || translate(lower(d.string_value), '?#', '//') || '/', p) > 0))))`

// Statistics whose name is the value. Countries, devices and browsers come
// from Umami, not from the site.
const eraseNamedSQL = `FROM web_metric_dimension
	WHERE tenant_id = $1 AND dimension IN ('event', 'referrer', 'wallet') AND lower(value) = $2`

type eraseResult struct {
	Sessions, Events int64
	From, To         *time.Time
	Stored           int64 // sessions of the project, to show how wide the match is
	Named            int64 // rows of statistics named after the value
}

func (r eraseResult) empty() bool { return r.Sessions == 0 && r.Named == 0 }

// errNoProject: the slug matches no project.
var errNoProject = errors.New("no project with this slug")

// eraseVisitor finds what the value identifies in the project and, with apply,
// deletes it. Without apply it changes nothing.
func eraseVisitor(ctx context.Context, pool, umami *pgxpool.Pool, slug string, q eraseQuery, apply bool) (r eraseResult, err error) {
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		var tenant string
		err := tx.QueryRow(ctx, "SELECT id::text FROM tenant WHERE slug = $1", slug).Scan(&tenant)
		if errors.Is(err, pgx.ErrNoRows) {
			return errNoProject
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT umami_website_id::text FROM site WHERE tenant_id = $1", tenant)
		if err != nil {
			return err
		}
		websites, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		if apply {
			// Waits for a compaction in progress and holds the next one, which
			// could otherwise write back a name read before the deletion.
			if _, err := tx.Exec(ctx, "LOCK TABLE web_metric_compaction IN SHARE ROW EXCLUSIVE MODE"); err != nil {
				return err
			}
		}
		if err := eraseSessions(ctx, umami, websites, q, apply, &r); err != nil {
			return fmt.Errorf("umami: %w", err)
		}
		if !apply {
			return tx.QueryRow(ctx, "SELECT count(*) "+eraseNamedSQL, tenant, q.Text).Scan(&r.Named)
		}
		tag, err := tx.Exec(ctx, "DELETE "+eraseNamedSQL, tenant, q.Text)
		if err != nil {
			return err
		}
		r.Named = tag.RowsAffected()
		if r.empty() {
			return nil
		}
		// The value itself is never recorded.
		_, err = tx.Exec(ctx, `INSERT INTO audit_log (at, actor_user_id, action, tenant_id, details)
			VALUES (clock_timestamp(), NULL, 'visitor.erased', $1,
				jsonb_build_object('sessions', $2::bigint, 'events', $3::bigint, 'statistics', $4::bigint))`,
			tenant, r.Sessions, r.Events, r.Named)
		return err
	})
	return r, err
}

func eraseSessions(ctx context.Context, umami *pgxpool.Pool, websites []string, q eraseQuery, apply bool, r *eraseResult) error {
	return pgx.BeginFunc(ctx, umami, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "CREATE TEMP TABLE erase_session (session_id uuid, website_id uuid) ON COMMIT DROP"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT INTO erase_session "+eraseMatchSQL, websites, q.Text, q.Paths, q.Params, q.Number); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `SELECT (SELECT count(*) FROM erase_session), count(*), min(e.created_at), max(e.created_at),
				(SELECT count(*) FROM session WHERE website_id = ANY($1::uuid[]))
			FROM website_event e JOIN erase_session x USING (session_id, website_id)`, websites).
			Scan(&r.Sessions, &r.Events, &r.From, &r.To, &r.Stored)
		if err != nil || !apply || r.Sessions == 0 {
			return err
		}
		return deleteErasedSessions(ctx, tx)
	})
}

// deleteErasedSessions deletes the sessions listed in the temporary table
// erase_session, with everything they hold. Same tables as pruneUmami: the
// gateway fills no other with a session.
func deleteErasedSessions(ctx context.Context, tx pgx.Tx) error {
	for _, sql := range []string{
		`DELETE FROM event_data d USING website_event e, erase_session x
			WHERE d.website_event_id = e.event_id AND e.session_id = x.session_id AND e.website_id = x.website_id`,
		"DELETE FROM revenue r USING erase_session x WHERE r.session_id = x.session_id AND r.website_id = x.website_id",
		"DELETE FROM website_event e USING erase_session x WHERE e.session_id = x.session_id AND e.website_id = x.website_id",
		"DELETE FROM session s USING erase_session x WHERE s.session_id = x.session_id AND s.website_id = x.website_id",
	} {
		if _, err := tx.Exec(ctx, sql); err != nil {
			return err
		}
	}
	return nil
}

// eraseQueuedSessions erases, in the umami database, the sessions the requests
// name, and tells how much went per website.
func eraseQueuedSessions(ctx context.Context, umami *pgxpool.Pool, queue []erasureRequest) (erased []erasedSite, err error) {
	err = pgx.BeginFunc(ctx, umami, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `CREATE TEMP TABLE erase_request (website_id uuid, token text, day date) ON COMMIT DROP;
			CREATE TEMP TABLE erase_session (session_id uuid, website_id uuid) ON COMMIT DROP`); err != nil {
			return err
		}
		if _, err := tx.CopyFrom(ctx, pgx.Identifier{"erase_request"}, []string{"website_id", "token", "day"},
			pgx.CopyFromSlice(len(queue), func(i int) ([]any, error) {
				return []any{queue[i].Website, queue[i].Token, queue[i].Day}, nil
			})); err != nil {
			return err
		}
		// The site and the day narrow the search by the index; the token alone
		// names the visitor.
		if _, err := tx.Exec(ctx, `INSERT INTO erase_session
			SELECT DISTINCT s.session_id, s.website_id FROM session s JOIN erase_request r
			  ON s.website_id = r.website_id AND s.created_at >= r.day::timestamp AT TIME ZONE 'UTC' AND s.distinct_id = r.token`); err != nil {
			return err
		}
		if erased, err = collect[erasedSite](ctx, tx, `SELECT x.website_id::text, count(DISTINCT x.session_id), count(e.event_id)
			FROM erase_session x LEFT JOIN website_event e ON e.session_id = x.session_id AND e.website_id = x.website_id
			GROUP BY 1`); err != nil {
			return err
		}
		return deleteErasedSessions(ctx, tx)
	})
	return erased, err
}

// Erasure asked by the visitor from the script (decision 0021). The gateway
// queues a request with the site and the visitor token of the day, the value
// Umami stores in session.distinct_id until the day ends (decision 0018).

type erasureRequest struct {
	Website, Token string
	Day            time.Time
}

type erasedSite struct {
	Website          string
	Sessions, Events int64
}

// eraseRequested empties the queue and erases the sessions the requests name.
// It runs before the compaction, so that an erased visit of today is in no
// count, and before the trimming that blanks the tokens of past days: a request
// made just before midnight still finds its sessions on the next run. A request
// that finds nothing (asked twice, or its day already trimmed) is just dropped.
//
// The requests leave the queue in the same transaction that records the result:
// if erasing fails they stay for the next run, and repeating is harmless. The
// caller then keeps the tokens of past days (trimUmamiSessions), so the next
// run still finds the sessions.
//
// The two databases cannot commit together. If the sessions are erased and
// this transaction then fails, the next run finds nothing left to erase and
// records nothing: the erasure happened, without its audit row.
func eraseRequested(ctx context.Context, pool, umami *pgxpool.Pool) (requests int, sessions int64, err error) {
	err = pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		queue, err := collect[erasureRequest](ctx, tx,
			"DELETE FROM visitor_erasure_request RETURNING umami_website_id::text, token, day")
		if err != nil || len(queue) == 0 {
			return err
		}
		requests = len(queue)
		erased, err := eraseQueuedSessions(ctx, umami, queue)
		if err != nil {
			return fmt.Errorf("umami: %w", err)
		}
		// One record per site and run, with counts only.
		for _, e := range erased {
			sessions += e.Sessions
			if _, err := tx.Exec(ctx, `INSERT INTO audit_log (at, actor_user_id, action, tenant_id, details)
				SELECT clock_timestamp(), NULL, 'visitor.erased', s.tenant_id,
					jsonb_build_object('sessions', $2::bigint, 'events', $3::bigint, 'by', 'visitor')
				FROM site s WHERE s.umami_website_id = $1::uuid`, e.Website, e.Sessions, e.Events); err != nil {
				return err
			}
		}
		return nil
	})
	return requests, sessions, err
}

// runEraseVisitor is the -erase-visitor command. The value comes from stdin,
// not from an argument: it is personal data and arguments stay in the shell
// history and in the process list. It is not printed either.
func runEraseVisitor(slug string, yes bool, in io.Reader, out io.Writer) int {
	fail := func(err error) int {
		fmt.Fprintf(out, "Failed: %v.\n", err)
		return 1
	}
	if slug == "" {
		return fail(errors.New("give --slug, the project's slug"))
	}
	cfg, err := loadConfig(os.Getenv)
	if err == nil && cfg.UmamiDatabaseURL == "" {
		err = errors.New("UMAMI_DATABASE_URL is empty")
	}
	if err != nil {
		return fail(err)
	}
	fmt.Fprint(out, "Value that identifies the visitor (a page path, an event property): ")
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return fail(err)
	}
	fmt.Fprintln(out)
	q, err := newEraseQuery(line)
	if err != nil {
		return fail(err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return fail(fmt.Errorf("DATABASE_URL: %w", err))
	}
	defer pool.Close()
	umami, err := pgxpool.New(ctx, cfg.UmamiDatabaseURL)
	if err != nil {
		return fail(fmt.Errorf("UMAMI_DATABASE_URL: %w", err))
	}
	defer umami.Close()

	r, err := eraseVisitor(ctx, pool, umami, slug, q, yes)
	if errors.Is(err, errNoProject) {
		return fail(err)
	}
	if err != nil {
		return fail(fmt.Errorf("%w. Run it again: repeating is safe", err))
	}
	if r.empty() {
		fmt.Fprintf(out, "Nothing in the project %s contains this value. Nothing to erase.\n", slug)
		return 0
	}
	if r.Sessions > 0 {
		fmt.Fprintf(out, "%d visit day(s) of the %d stored, with %d event(s) from %s to %s (UTC).\n", r.Sessions, r.Stored, r.Events,
			r.From.UTC().Format(time.DateOnly), r.To.UTC().Format(time.DateOnly))
	}
	if r.Named > 0 {
		fmt.Fprintf(out, "%d row(s) of statistics named after the value (custom event, referrer or wallet).\n", r.Named)
	}
	if !yes {
		fmt.Fprintln(out, "Nothing was erased. This cannot be undone; anyone else whose visit contains the value is erased too. "+
			"Run it again with --yes to erase.")
		return 0
	}
	fmt.Fprintln(out, "Erased. The other counts stay: they hold no visitor.")
	return 0
}
