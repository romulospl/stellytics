package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/romulospl/stellytics/services/internal/pgtest"
)

func query(t *testing.T, value string) eraseQuery {
	t.Helper()
	q, err := newEraseQuery(value)
	if err != nil {
		t.Fatal(err)
	}
	return q
}

func TestEraseQueryRefusesEmptyValues(t *testing.T) {
	for _, value := range []string{"", "  \n", "/", "//", "/?#", "a\x00b", "\xff"} {
		if _, err := newEraseQuery(value); err == nil {
			t.Errorf("%q must be refused", value)
		}
	}
}

// What counts as containing the value, one event per case.
func TestEraseMatch(t *testing.T) {
	f := newFixture(t)
	at := time.Now().UTC().Add(-time.Hour)
	cases := []struct {
		name, value, column, stored string
		want                        bool
	}{
		{"same path", "/profile/maria", "url_path", "/profile/maria", true},
		{"trailing slash and case", "/Profile/Maria", "url_path", "/profile/maria/", true},
		{"below the path", "/profile/maria", "url_path", "/profile/maria/settings", true},
		{"only the name", "maria", "url_path", "/profile/maria", true},
		{"fragment", "maria", "url_path", "/profile#maria", true},
		{"not part of a word", "maria", "url_path", "/profile/mariana", false},
		{"not a longer path", "/profile/maria", "url_path", "/profile/mar", false},
		{"percent-encoded value", "/perfil/jos%C3%A9", "url_path", "/perfil/josé", true},
		{"email in the path", "maria@x.org", "url_path", "/u/maria@x.org", true},
		{"encoded email in the path", "maria@x.org", "url_path", "/u/maria%40x.org", true},
		{"LIKE wildcards are plain text", "mar_a", "url_path", "/profile/maria", false},
		{"referrer path", "/profile/maria", "referrer_path", "/profile/maria", true},
		{"query parameter", "maria@x.org", "url_query", "a=1&email=maria%40x.org&b=2", true},
		{"query parameter with a space", "maria silva", "url_query", "name=Maria+Silva", true},
		{"part of a parameter", "maria", "url_query", "name=mariana", false},
		{"referrer query", "maria", "referrer_query", "u=maria", true},
		{"utm", "maria", "utm_content", "Maria", true},
		{"event name", "maria_signed", "event_name", "maria_signed", true},
		{"event property", "Maria Silva", "string_value", "maria silva", true},
		{"path in a property", "/profile/maria", "string_value", "/profile/maria/edit", true},
		{"number in a property", "42", "number_value", "42", true},
		{"another number", "42", "number_value", "421", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			website := pgtest.NewUUID(t)
			session := f.session(website, at, "BR", "laptop", "chrome")
			event := f.event(website, session, pgtest.NewUUID(t), at, 1, "", "")
			if strings.HasSuffix(c.column, "_value") {
				f.exec(f.umami, "INSERT INTO event_data (website_id, website_event_id, data_key, "+c.column+", created_at) VALUES ($1, $2, 'k', $3::text::"+
					map[string]string{"string_value": "text", "number_value": "numeric"}[c.column]+", $4)", website, event, c.stored, at)
			} else {
				f.exec(f.umami, "UPDATE website_event SET "+c.column+" = $1 WHERE event_id = $2", c.stored, event)
			}
			var r eraseResult
			if err := eraseSessions(t.Context(), f.umami, []string{website}, query(t, c.value), false, &r); err != nil {
				t.Fatal(err)
			}
			if got := r.Sessions == 1; got != c.want {
				t.Errorf("%q in %s = %q: found %v, want %v", c.value, c.column, c.stored, got, c.want)
			}
		})
	}
}

func (f *fixture) umamiCount(sql string, args ...any) (n int64) {
	f.t.Helper()
	if err := f.umami.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatal(err)
	}
	return n
}

func TestEraseVisitor(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	slug := "web-" + f.tenant
	now := time.Now().UTC()
	at := now.Add(-25 * time.Hour)
	path := func(event, path string) {
		f.exec(f.umami, "UPDATE website_event SET url_path = $1 WHERE event_id = $2", path, event)
	}

	// Maria: a visit with her profile and, in the same session, another page and
	// an event with a property and a revenue.
	maria := f.session(f.website, at, "BR", "laptop", "chrome")
	path(f.event(f.website, maria, pgtest.NewUUID(t), at, 1, "", ""), "/profile/maria")
	f.event(f.website, maria, pgtest.NewUUID(t), at, 1, "", "")
	bought := f.event(f.website, maria, pgtest.NewUUID(t), at, 2, "maria", "")
	f.exec(f.umami, "INSERT INTO event_data (website_id, website_event_id, data_key, string_value, created_at) VALUES ($1, $2, 'plan', 'pro', $3)", f.website, bought, at)
	f.exec(f.umami, "INSERT INTO revenue (website_id, session_id, created_at) VALUES ($1, $2, $3)", f.website, maria, at)
	// Another visitor of the same site and one of another project with the same path.
	other := f.session(f.website, at, "DE", "mobile", "ios")
	path(f.event(f.website, other, pgtest.NewUUID(t), at, 1, "", ""), "/profile/mariana")
	foreign := f.session(f.unknown, at, "US", "laptop", "chrome")
	path(f.event(f.unknown, foreign, pgtest.NewUUID(t), at, 1, "", ""), "/profile/maria")

	if _, err := compactWeb(ctx, f.pool, f.umami, now); err != nil {
		t.Fatal(err)
	}
	pageviews := f.count("SELECT sum(pageviews) FROM web_metric_day WHERE tenant_id = $1", f.tenant)
	q := query(t, "maria")

	if _, err := eraseVisitor(ctx, f.pool, f.umami, "no-such-project", q, true); err != errNoProject {
		t.Fatalf("unknown project: %v", err)
	}
	// Showing changes nothing.
	shown, err := eraseVisitor(ctx, f.pool, f.umami, slug, q, false)
	if err != nil {
		t.Fatal(err)
	}
	if shown.Sessions != 1 || shown.Events != 3 || shown.Stored != 2 || shown.Named != 1 {
		t.Fatalf("shown = %+v; want 1 of 2 sessions, 3 events and 1 statistic", shown)
	}
	if n := f.umamiCount("SELECT count(*) FROM website_event"); n != 5 {
		t.Fatalf("showing deleted events: %d left", n)
	}

	erased, err := eraseVisitor(ctx, f.pool, f.umami, slug, q, true)
	if err != nil {
		t.Fatal(err)
	}
	if erased.Sessions != 1 || erased.Events != 3 || erased.Named != 1 {
		t.Fatalf("erased = %+v", erased)
	}
	for table, want := range map[string]int64{"session": 2, "website_event": 2, "event_data": 0, "revenue": 0} {
		if n := f.umamiCount("SELECT count(*) FROM " + table); n != want {
			t.Errorf("%s: %d rows left, want %d (the other visitor and the other project)", table, n, want)
		}
	}
	// The name is gone from the statistics; the counts stay.
	if n := f.count("SELECT count(*) FROM web_metric_dimension WHERE tenant_id = $1 AND value = 'maria'", f.tenant); n != 0 {
		t.Error("the event named after the visitor stayed in the statistics")
	}
	if n := f.count("SELECT sum(pageviews) FROM web_metric_day WHERE tenant_id = $1", f.tenant); n != pageviews {
		t.Errorf("page views = %d, want the same %d", n, pageviews)
	}
	// Recorded once, without the value; a second run finds nothing and records nothing.
	again, err := eraseVisitor(ctx, f.pool, f.umami, slug, q, true)
	if err != nil || !again.empty() {
		t.Errorf("second run = %+v, %v; want nothing", again, err)
	}
	if n := f.count(`SELECT count(*) FROM audit_log WHERE tenant_id = $1 AND action = 'visitor.erased' AND actor_user_id IS NULL
		AND details = '{"sessions": 1, "events": 3, "statistics": 1}'`, f.tenant); n != 1 {
		t.Errorf("audit records = %d, want 1 with the counts only", n)
	}
	if n := f.count("SELECT count(*) FROM audit_log WHERE tenant_id = $1", f.tenant); n != 1 {
		t.Errorf("audit records of the project = %d, want 1", n)
	}
}

// A compaction that read the events before the erasure must not write the name
// back after it.
func TestEraseVisitorWaitsForCompaction(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	// What compactWebDay does: the marker first, the rows later.
	if _, err := tx.Exec(ctx, "INSERT INTO web_metric_compaction (day) VALUES ('2026-12-10')"); err != nil {
		t.Fatal(err)
	}
	done := make(chan eraseResult, 1)
	go func() {
		r, err := eraseVisitor(ctx, f.pool, f.umami, "web-"+f.tenant, query(t, "maria"), true)
		if err != nil {
			t.Error(err)
		}
		done <- r
	}()
	select {
	case <-done:
		t.Fatal("the erasure did not wait for the compaction")
	case <-time.After(300 * time.Millisecond):
	}
	if _, err := tx.Exec(ctx, "INSERT INTO web_metric_dimension (site_id, tenant_id, day, dimension, value, count) VALUES ($1, $2, '2026-12-10', 'event', 'maria', 1)",
		f.site, f.tenant); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if r := <-done; r.Named != 1 {
		t.Errorf("statistics erased = %d, want the row the compaction wrote", r.Named)
	}
}

// The command: shows without -yes, erases with it, and never prints the value.
func TestRunEraseVisitor(t *testing.T) {
	f := newFixture(t)
	at := time.Now().UTC()
	session := f.session(f.website, at, "BR", "laptop", "chrome")
	f.exec(f.umami, "UPDATE website_event SET url_path = '/u/zoe' WHERE event_id = $1", f.event(f.website, session, pgtest.NewUUID(t), at, 1, "", ""))
	t.Setenv("DATABASE_URL", f.pool.Config().ConnString())
	t.Setenv("UMAMI_DATABASE_URL", f.umami.Config().ConnString())

	run := func(slug, in string, yes bool) (int, string) {
		var out bytes.Buffer
		code := runEraseVisitor(slug, yes, strings.NewReader(in), &out)
		if strings.Contains(out.String(), "zoe") {
			t.Errorf("the value was printed: %s", &out)
		}
		return code, out.String()
	}
	slug := "web-" + f.tenant
	if code, out := run("", "zoe\n", true); code != 1 || !strings.Contains(out, "--slug") {
		t.Errorf("no slug: %d, %s", code, out)
	}
	if code, out := run(slug, "\n", true); code != 1 {
		t.Errorf("empty value: %d, %s", code, out)
	}
	if code, out := run(slug, "zoe\n", false); code != 0 || !strings.Contains(out, "Nothing was erased") {
		t.Errorf("showing: %d, %s", code, out)
	}
	if n := f.umamiCount("SELECT count(*) FROM session"); n != 1 {
		t.Fatal("showing erased the session")
	}
	if code, out := run(slug, "zoe", true); code != 0 || !strings.Contains(out, "Erased.") {
		t.Errorf("erasing: %d, %s", code, out)
	}
	if n := f.umamiCount("SELECT count(*) FROM session"); n != 0 {
		t.Error("the session stayed")
	}
	if code, out := run(slug, "zoe\n", true); code != 0 || !strings.Contains(out, "Nothing to erase") {
		t.Errorf("second run: %d, %s", code, out)
	}
}

// Erasure asked by the visitor from the script (decision 0021).

func (f *fixture) tokenSession(website string, at time.Time, token string, events int) string {
	f.t.Helper()
	session := f.session(website, at, "BR", "laptop", "chrome")
	f.exec(f.umami, "UPDATE session SET distinct_id = $1 WHERE session_id = $2", token, session)
	for range events {
		event := f.event(website, session, pgtest.NewUUID(f.t), at, 1, "", "")
		f.exec(f.umami, "INSERT INTO event_data (website_id, website_event_id, data_key, string_value, created_at) VALUES ($1, $2, 'k', 'v', $3)", website, event, at)
	}
	f.exec(f.umami, "INSERT INTO revenue (website_id, session_id, created_at) VALUES ($1, $2, $3)", website, session, at)
	return session
}

func (f *fixture) request(website, token string, day time.Time) {
	f.t.Helper()
	f.exec(f.pool, "INSERT INTO visitor_erasure_request (umami_website_id, token, day) VALUES ($1, $2, $3)", website, token, day)
}

func (f *fixture) sessionExists(session string) bool {
	f.t.Helper()
	return f.umamiCount("SELECT count(*) FROM session WHERE session_id = $1", session) == 1
}

func TestEraseRequested(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	now := time.Now().UTC()
	today := utcDay(now)

	asked := f.tokenSession(f.website, now, "token-asked", 2)
	other := f.tokenSession(f.website, now, "token-other", 1)
	// The same token on another site is another visitor: the key mixes the site in.
	foreign := f.tokenSession(f.unknown, now, "token-asked", 1)
	f.request(f.website, "token-asked", today)
	f.request(f.website, "token-nobody", today)
	f.request(pgtest.NewUUID(t), "token-asked", today) // a site erased meanwhile

	requests, sessions, err := eraseRequested(ctx, f.pool, f.umami)
	if err != nil || requests != 3 || sessions != 1 {
		t.Fatalf("eraseRequested = %d requests, %d sessions, %v; want 3, 1 and no error", requests, sessions, err)
	}
	if f.sessionExists(asked) || !f.sessionExists(other) || !f.sessionExists(foreign) {
		t.Errorf("sessions left: asked %v, other %v, foreign %v; want only the asked one gone",
			f.sessionExists(asked), f.sessionExists(other), f.sessionExists(foreign))
	}
	for table, want := range map[string]int64{"website_event": 2, "event_data": 2, "revenue": 2} {
		if n := f.umamiCount("SELECT count(*) FROM " + table); n != want {
			t.Errorf("%s: %d rows left, want %d (the other visitor and the other site)", table, n, want)
		}
	}
	if n := f.count("SELECT count(*) FROM visitor_erasure_request"); n != 0 {
		t.Errorf("%d requests left in the queue", n)
	}
	// One record for the project, with counts and nothing of the visitor.
	if n := f.count(`SELECT count(*) FROM audit_log WHERE tenant_id = $1 AND action = 'visitor.erased' AND actor_user_id IS NULL
		AND details = '{"sessions": 1, "events": 2, "by": "visitor"}'`, f.tenant); n != 1 {
		t.Errorf("audit records = %d, want 1 with the counts only", n)
	}

	// Asked again, or with nothing queued: nothing erased and nothing recorded.
	f.request(f.website, "token-asked", today)
	if requests, sessions, err := eraseRequested(ctx, f.pool, f.umami); err != nil || requests != 1 || sessions != 0 {
		t.Errorf("second run = %d requests, %d sessions, %v; want 1, 0", requests, sessions, err)
	}
	if requests, _, err := eraseRequested(ctx, f.pool, f.umami); err != nil || requests != 0 {
		t.Errorf("empty queue = %d requests, %v", requests, err)
	}
	if n := f.count("SELECT count(*) FROM audit_log"); n != 1 {
		t.Errorf("audit records = %d, want still 1", n)
	}
}

// A request made just before midnight is still honoured by the first run of
// the next day, because it runs before the tokens of past days are blanked.
func TestEraseRequestedAcrossMidnight(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	yesterday := utcDay(time.Now()).Add(-10 * time.Minute)
	inTime := f.tokenSession(f.website, yesterday, "token-in-time", 1)
	late := f.tokenSession(f.website, yesterday, "token-late", 1)

	f.request(f.website, "token-in-time", utcDay(yesterday))
	if _, sessions, err := eraseRequested(ctx, f.pool, f.umami); err != nil || sessions != 1 || f.sessionExists(inTime) {
		t.Fatalf("request of yesterday, first run of today: %d sessions, %v; want it erased", sessions, err)
	}
	// Once trimmed, a past day has no token left to find anyone by.
	// A run whose requests failed keeps the tokens, and the next one still finds the session.
	if _, err := trimUmamiSessions(ctx, f.umami, true); err != nil {
		t.Fatal(err)
	}
	kept := f.tokenSession(f.website, yesterday, "token-kept", 1)
	f.request(f.website, "token-kept", utcDay(yesterday))
	if _, err := trimUmamiSessions(ctx, f.umami, true); err != nil {
		t.Fatal(err)
	}
	if _, sessions, err := eraseRequested(ctx, f.pool, f.umami); err != nil || sessions != 1 || f.sessionExists(kept) {
		t.Fatalf("request after a run that kept the tokens: %d sessions, %v; want it erased", sessions, err)
	}
	if _, err := trimUmamiSessions(ctx, f.umami, false); err != nil {
		t.Fatal(err)
	}
	f.request(f.website, "token-late", utcDay(yesterday))
	if requests, sessions, err := eraseRequested(ctx, f.pool, f.umami); err != nil || requests != 1 || sessions != 0 || !f.sessionExists(late) {
		t.Errorf("request after the trimming: %d requests, %d sessions, %v; want it dropped and nothing erased", requests, sessions, err)
	}
}

// If erasing fails, the requests stay for the next run.
func TestEraseRequestedKeepsTheQueueOnFailure(t *testing.T) {
	ctx := t.Context()
	f := newFixture(t)
	now := time.Now().UTC()
	asked := f.tokenSession(f.website, now, "token-asked", 1)
	f.request(f.website, "token-asked", utcDay(now))

	f.exec(f.umami, "ALTER TABLE revenue RENAME TO hidden")
	if _, _, err := eraseRequested(ctx, f.pool, f.umami); err == nil {
		t.Fatal("a failure in Umami should return an error")
	}
	if n := f.count("SELECT count(*) FROM visitor_erasure_request"); n != 1 || !f.sessionExists(asked) {
		t.Fatalf("after the failure: %d requests, session there %v; want both untouched", n, f.sessionExists(asked))
	}
	f.exec(f.umami, "ALTER TABLE hidden RENAME TO revenue")
	if _, sessions, err := eraseRequested(ctx, f.pool, f.umami); err != nil || sessions != 1 || f.sessionExists(asked) {
		t.Errorf("next run: %d sessions, %v; want it erased", sessions, err)
	}
}
