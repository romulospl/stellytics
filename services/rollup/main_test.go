package main

import (
	"context"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/romulospl/stellytics/services/internal/pgtest"
)

func TestLoadConfig(t *testing.T) {
	env := map[string]string{"DATABASE_URL": "postgres://x"}
	get := func(k string) string { return env[k] }
	c, err := loadConfig(get)
	if err != nil || c.Interval != 15*time.Minute || c.Lookback != 48*time.Hour || c.ListenAddr != ":8080" {
		t.Fatalf("defaults: %+v, %v", c, err)
	}
	// Umami retention: without UMAMI_DATABASE_URL it is off, with the default
	// number of days untouched (docs/umami.md).
	if c.UmamiDatabaseURL != "" || c.UmamiRetentionDays != defaultUmamiRetentionDays {
		t.Errorf("Umami retention by default: %+v", c)
	}
	for k, v := range map[string]string{"ROLLUP_INTERVAL": "abc", "ROLLUP_LOOKBACK": "1h"} {
		env[k] = v
		if _, err := loadConfig(get); err == nil {
			t.Errorf("%s=%s should fail", k, v)
		}
		delete(env, k)
	}
	delete(env, "DATABASE_URL")
	if _, err := loadConfig(get); err == nil {
		t.Error("without DATABASE_URL it should fail")
	}
}

// The Umami retention (#154): on with UMAMI_DATABASE_URL, off with 0, and it
// refuses invalid days or days without a database.
func TestLoadConfigUmami(t *testing.T) {
	env := map[string]string{"DATABASE_URL": "postgres://x", "UMAMI_DATABASE_URL": "postgres://umami"}
	get := func(k string) string { return env[k] }
	c, err := loadConfig(get)
	if err != nil || c.UmamiDatabaseURL != "postgres://umami" || c.UmamiRetentionDays != defaultUmamiRetentionDays {
		t.Fatalf("retention default: %+v, %v", c, err)
	}
	env["UMAMI_RETENTION_DAYS"] = "0"
	if c, err = loadConfig(get); err != nil || c.UmamiRetentionDays != 0 {
		t.Fatalf("0 turns the pruning off: %+v, %v", c, err)
	}
	for _, v := range []string{"-1", "abc", "1"} {
		env["UMAMI_RETENTION_DAYS"] = v
		if _, err := loadConfig(get); err == nil {
			t.Errorf("UMAMI_RETENTION_DAYS=%s should fail", v)
		}
	}
	delete(env, "UMAMI_DATABASE_URL")
	delete(env, "UMAMI_RETENTION_DAYS")
	env["UMAMI_RETENTION_DAYS"] = "30"
	if _, err := loadConfig(get); err == nil {
		t.Error("days without UMAMI_DATABASE_URL should fail")
	}
}

// Rolls up a 1-minute point from two hours ago through the same call as the service, twice.
func TestNextRun(t *testing.T) {
	for _, c := range []struct {
		interval time.Duration
		failed   bool
		want     time.Duration
	}{
		{15 * time.Minute, false, 15 * time.Minute},
		{15 * time.Minute, true, retryDelay},
		{10 * time.Second, true, 10 * time.Second},
	} {
		if got := nextRun(c.interval, c.failed); got != c.want {
			t.Errorf("nextRun(%s, %v) = %s, want %s", c.interval, c.failed, got, c.want)
		}
	}
}

func TestMaintain(t *testing.T) {
	adminURL := os.Getenv("DATABASE_URL")
	if adminURL == "" {
		t.Skip("DATABASE_URL not set")
	}
	ctx := context.Background()
	adminURL = pgtest.Database(t, adminURL)
	pool, err := pgxpool.New(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	tenantID, serviceID := pgtest.NewUUID(t), pgtest.NewUUID(t)
	t.Cleanup(func() {
		for _, tbl := range []string{"api_metric_1m", "api_metric_1h", "api_metric_1d"} {
			_, _ = pool.Exec(context.Background(), "DELETE FROM "+tbl+" WHERE tenant_id = $1", tenantID)
		}
	})
	at := time.Now().UTC().Truncate(time.Hour).Add(-2 * time.Hour)
	_, err = pool.Exec(ctx, `INSERT INTO api_metric_1m (bucket_start, tenant_id, api_service_id, route, method,
		status_code, request_count, duration_sum, duration_buckets)
		VALUES ($1, $2, $3, '/r', 'GET', 200, 3, 0.3, '{0,0,0,3,0,0,0,0,0,0,0,0,0,0,0}')`, at, tenantID, serviceID)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := maintain(ctx, pool, 48*time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	for _, tbl := range []string{"api_metric_1h", "api_metric_1d"} {
		var n int64
		if err := pool.QueryRow(ctx, "SELECT sum(request_count) FROM "+tbl+" WHERE tenant_id = $1", tenantID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 3 {
			t.Errorf("%s: %d requests, expected 3", tbl, n)
		}
	}
}

// umamiTestDB creates a database of its own with what the job touches in the
// Umami 3.4.1 schema (which has no foreign keys). It is separate from the
// portal's, whose migrations create tables with the same names.
func umamiTestDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	adminURL := os.Getenv("DATABASE_URL")
	if adminURL == "" {
		t.Skip("DATABASE_URL not set")
	}
	ctx := context.Background()
	admin, err := pgx.Connect(ctx, adminURL)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	var canCreate bool
	if err := admin.QueryRow(ctx, `SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user`).Scan(&canCreate); err != nil {
		t.Fatal(err)
	}
	if !canCreate {
		t.Skip("the DATABASE_URL user cannot create a database for the Umami schema")
	}
	name := "rollup_umami_test_" + pgtest.NewUUID(t)
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{name}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx := context.Background()
		c, err := pgx.Connect(ctx, adminURL)
		if err != nil {
			t.Errorf("dropping %s: %v", name, err)
			return
		}
		defer c.Close(ctx)
		if _, err := c.Exec(ctx, "DROP DATABASE "+pgx.Identifier{name}.Sanitize()+" WITH (FORCE)"); err != nil {
			t.Errorf("dropping %s: %v", name, err)
		}
	})

	u, err := url.Parse(adminURL)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	_, err = pool.Exec(ctx, `
		CREATE TABLE session (session_id uuid primary key, website_id uuid, browser varchar(20), device varchar(20),
			screen varchar(11), language varchar(35), country char(2), region varchar(20), city varchar(50),
			distinct_id varchar(50), created_at timestamptz not null);
		CREATE TABLE website_event (event_id uuid primary key default gen_random_uuid(), website_id uuid, session_id uuid not null,
			visit_id uuid, event_type int not null default 1, event_name varchar(50), referrer_domain varchar(500),
			url_path varchar(500) not null default '/', url_query varchar(500), referrer_path varchar(500), referrer_query varchar(500),
			page_title varchar(500), tag varchar(50), utm_source varchar(255), utm_medium varchar(255), utm_campaign varchar(255),
			utm_content varchar(255), utm_term varchar(255), hostname varchar(100), created_at timestamptz not null default CURRENT_TIMESTAMP);
		CREATE TABLE event_data (event_data_id uuid primary key default gen_random_uuid(), website_id uuid,
			website_event_id uuid not null, data_key varchar(500) not null, string_value varchar(500), number_value decimal(19,4),
			data_type int not null default 1, created_at timestamptz not null);
		CREATE TABLE revenue (revenue_id uuid primary key default gen_random_uuid(), website_id uuid, session_id uuid, created_at timestamptz not null)`)
	if err != nil {
		t.Fatal(err)
	}
	return pool
}

// The Umami pruning (#154): it deletes the old event and session, and keeps
// the old session that still backs a recent event.
func TestPruneUmami(t *testing.T) {
	ctx := context.Background()
	pool := umamiTestDB(t)

	now := time.Now().UTC()
	old := now.AddDate(0, 0, -400)
	recent := now.Add(-24 * time.Hour)
	oldAlone, oldWithRecent, recentSession := pgtest.NewUUID(t), pgtest.NewUUID(t), pgtest.NewUUID(t)
	oldEvent, recentEvent := pgtest.NewUUID(t), pgtest.NewUUID(t)
	_, err := pool.Exec(ctx, `INSERT INTO session (session_id, created_at) VALUES
		($1, $4), ($2, $4), ($3, $5)`,
		oldAlone, oldWithRecent, recentSession, old, recent)
	if err != nil {
		t.Fatal(err)
	}
	_, err = pool.Exec(ctx, `INSERT INTO website_event (event_id, session_id, created_at) VALUES
		($1, $2, $4), ($3, $6, $5)`,
		oldEvent, oldAlone, recentEvent, old, recent, oldWithRecent)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := pool.Exec(ctx, `INSERT INTO event_data (website_event_id, data_key, created_at) VALUES ($1, 'k', $3), ($2, 'k', $4)`,
		oldEvent, recentEvent, old, recent); err != nil {
		t.Fatal(err)
	}

	// Expected: the old event and the old session without events go; the old
	// session that backs a recent event and the recent session stay.
	cutoff := utcDay(now).AddDate(0, 0, -defaultUmamiRetentionDays)
	events, sessions, err := pruneUmami(ctx, pool, cutoff)
	if err != nil {
		t.Fatal(err)
	}
	if events != 1 || sessions != 1 {
		t.Fatalf("deleted: %d events, %d sessions; expected 1 and 1", events, sessions)
	}
	var n int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM website_event WHERE session_id = $1", oldWithRecent).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Errorf("did the recent event of the old session survive? count=%d", n)
	}
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM session WHERE session_id = $1", oldWithRecent).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Error("old session with a recent event should stay")
	}
	// The properties of an event go with it.
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM event_data").Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Errorf("event_data rows = %d, want only the recent event's", n)
	}
	// Idempotent: a second run deletes nothing.
	if events, sessions, err = pruneUmami(ctx, pool, cutoff); err != nil || events != 0 || sessions != 0 {
		t.Fatalf("second run: %d events, %d sessions, %v; expected nothing", events, sessions, err)
	}

	// Trimming (decision 0018): region, city, screen and language go at once;
	// the visitor token goes once its UTC day has ended; the rest stays.
	todaySession := pgtest.NewUUID(t)
	if _, err := pool.Exec(ctx, `INSERT INTO session (session_id, created_at) VALUES ($1, now())`, todaySession); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE session SET country = 'BR', device = 'laptop', region = 'BR-PE', city = 'Recife',
		screen = '1920x1080', language = 'pt-BR', distinct_id = 'token-of-the-day'
		WHERE session_id IN ($1, $2)`, recentSession, todaySession); err != nil {
		t.Fatal(err)
	}
	// While erasure requests are failing, the tokens of past days are kept.
	trimmed, err := trimUmamiSessions(ctx, pool, true)
	if err != nil || trimmed != 2 {
		t.Fatalf("trimUmamiSessions keeping tokens: %d sessions, %v; expected 2", trimmed, err)
	}
	var kept int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM session WHERE distinct_id = 'token-of-the-day' AND region IS NULL`).Scan(&kept); err != nil || kept != 2 {
		t.Fatalf("tokens kept = %d, %v; want both, with the region already blank", kept, err)
	}
	if again, err := trimUmamiSessions(ctx, pool, true); err != nil || again != 0 {
		t.Fatalf("keeping tokens, second run: %d sessions, %v; expected nothing", again, err)
	}
	trimmed, err = trimUmamiSessions(ctx, pool, false)
	if err != nil || trimmed != 1 {
		t.Fatalf("trimUmamiSessions: %d sessions, %v; expected the one of a past day", trimmed, err)
	}
	for id, wantToken := range map[string]bool{recentSession: false, todaySession: true} {
		var country, device string
		var region, city, screen, language, token *string
		if err := pool.QueryRow(ctx, `SELECT country, device, region, city, screen, language, distinct_id
			FROM session WHERE session_id = $1`, id).Scan(&country, &device, &region, &city, &screen, &language, &token); err != nil {
			t.Fatal(err)
		}
		if country != "BR" || device != "laptop" {
			t.Errorf("country and device must stay: %q, %q", country, device)
		}
		if region != nil || city != nil || screen != nil || language != nil {
			t.Errorf("region, city, screen and language must be blank: %v %v %v %v", region, city, screen, language)
		}
		if (token != nil) != wantToken {
			t.Errorf("token kept = %v, want %v (it stays only during its UTC day)", token != nil, wantToken)
		}
	}
	if trimmed, err = trimUmamiSessions(ctx, pool, false); err != nil || trimmed != 0 {
		t.Fatalf("second trimming: %d sessions, %v; expected nothing", trimmed, err)
	}
}
