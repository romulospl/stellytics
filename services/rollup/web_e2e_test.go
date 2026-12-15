//go:build e2e

package main

// Parity of the web aggregates with Umami's own API (#198), on the real 3.4.1:
// a synthetic closed day is written straight into the umami database, read by
// the same queries as the compaction and compared with /stats, /pageviews,
// /metrics and /event-data/values for that day. It writes nothing to the
// stellytics database. Run with the local environment up and Umami published
// (infra/compose/umami-port.yaml):
//
//	go test -tags e2e -run TestE2E ./rollup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"os"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/romulospl/stellytics/services/internal/pgtest"
)

func envOr(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

var e2eUmamiURL = envOr("UMAMI_URL", "http://127.0.0.1:3001")

func umamiCall(t *testing.T, token, method, path string, body, out any) {
	t.Helper()
	var payload io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		payload = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e2eUmamiURL+path, payload)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("%s %s = %d: %s", method, path, resp.StatusCode, b)
	}
	if out != nil {
		if err := json.Unmarshal(b, out); err != nil {
			t.Fatalf("%s: %v: %s", path, err, b)
		}
	}
}

// umamiInt reads a count that the API sends as a number or as a string.
type umamiInt int64

func (n *umamiInt) UnmarshalJSON(b []byte) error {
	v, err := strconv.ParseInt(string(bytes.Trim(b, `"`)), 10, 64)
	*n = umamiInt(v)
	return err
}

func TestE2EWebParity(t *testing.T) {
	ctx := context.Background()
	db, err := pgxpool.New(ctx, envOr("UMAMI_DATABASE_URL", "postgres://umami:umami@127.0.0.1:5432/umami"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	var login struct{ Token string }
	umamiCall(t, "", http.MethodPost, "/api/auth/login",
		map[string]string{"username": "admin", "password": envOr("UMAMI_PASSWORD", "umami")}, &login)
	var website struct{ ID string }
	umamiCall(t, login.Token, http.MethodPost, "/api/websites", map[string]string{"name": "parity", "domain": "parity.example"}, &website)

	// Yesterday: closed, and still inside any raw retention.
	day := utcDay(time.Now()).AddDate(0, 0, -1)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		for _, table := range []string{"event_data", "website_event", "session"} {
			_, _ = db.Exec(ctx, "DELETE FROM "+table+" WHERE website_id = $1", website.ID)
		}
		umamiCall(t, login.Token, http.MethodDelete, "/api/websites/"+website.ID, nil, nil)
	})

	// A fixed seed: 40 visitors with 1 to 3 visits of mixed events.
	rnd := rand.New(rand.NewPCG(198, 1))
	pick := func(values ...string) string { return values[rnd.IntN(len(values))] }
	event := func(session, visit string, at time.Time, eventType int, name, referrer string) string {
		id := pgtest.NewUUID(t)
		exec(`INSERT INTO website_event (event_id, website_id, session_id, visit_id, created_at, url_path, event_type, event_name, referrer_domain, hostname)
			VALUES ($1, $2, $3, $4, $5, '/', $6, nullif($7, ''), $8, 'www.parity.example')`,
			id, website.ID, session, visit, at, eventType, name, referrer)
		return id
	}
	for range 40 {
		session := pgtest.NewUUID(t)
		first := day.Add(time.Duration(rnd.IntN(20*3600)) * time.Second)
		exec(`INSERT INTO session (session_id, website_id, country, device, browser, created_at)
			VALUES ($1, $2, nullif($3, ''), $4, $5, $6)`,
			session, website.ID, pick("BR", "DE", "US", ""), pick("laptop", "mobile", "desktop"), pick("chrome", "ios", "firefox"), first)
		for v := range 1 + rnd.IntN(3) {
			visit := pgtest.NewUUID(t)
			at := first.Add(time.Duration(v) * time.Hour)
			for range 1 + rnd.IntN(4) {
				switch rnd.IntN(6) {
				case 0:
					event(session, visit, at, 2, pick("signup", "swap_submitted"), "")
				case 1:
					id := event(session, visit, at, 2, "wallet_selected", "")
					exec(`INSERT INTO event_data (event_data_id, website_id, website_event_id, data_key, string_value, data_type, created_at)
						VALUES ($1, $2, $3, 'wallet', $4, 1, $5)`, pgtest.NewUUID(t), website.ID, id, pick("xbull", "freighter"), at)
				case 2:
					event(session, visit, at, 5, "", "")
				default:
					event(session, visit, at, 1, "", pick("github.com", "google.com", "parity.example", ""))
				}
				at = at.Add(time.Duration(rnd.IntN(300_000)) * time.Millisecond)
			}
		}
	}
	// The edges of the day, and one event on each side of it.
	edge := pgtest.NewUUID(t)
	exec("INSERT INTO session (session_id, website_id, country, device, browser, created_at) VALUES ($1, $2, 'BR', 'laptop', 'chrome', $3)", edge, website.ID, day)
	next := day.AddDate(0, 0, 1)
	for _, at := range []time.Time{day.Add(-time.Millisecond), day, next.Add(-time.Millisecond), next} {
		event(edge, pgtest.NewUUID(t), at, 1, "", "github.com")
	}

	got, err := readWebDay(ctx, db, day)
	if err != nil {
		t.Fatal(err)
	}
	got.onlyWebsites(func(w string) bool { return w == website.ID })

	path := "/api/websites/" + website.ID
	span := fmt.Sprintf("startAt=%d&endAt=%d", day.UnixMilli(), next.UnixMilli()-1)

	var stats struct{ Pageviews, Visitors, Visits, Bounces, Totaltime umamiInt }
	umamiCall(t, login.Token, http.MethodGet, path+"/stats?"+span, nil, &stats)
	want := []webDayRow{{website.ID, int64(stats.Pageviews), int64(stats.Visitors), int64(stats.Visits), int64(stats.Bounces), int64(stats.Totaltime)}}
	if stats.Bounces == 0 || stats.Totaltime == 0 || !slices.Equal(got.Days, want) {
		t.Errorf("day = %+v\nUmami %+v", got.Days, want)
	}

	type point struct {
		X string
		Y umamiInt
	}
	var series struct{ Pageviews, Sessions []point }
	umamiCall(t, login.Token, http.MethodGet, path+"/pageviews?"+span+"&unit=hour&timezone=UTC", nil, &series)
	var hours []webHourRow
	for i, p := range series.Pageviews {
		at, err := time.Parse(time.RFC3339, p.X)
		if err != nil {
			t.Fatal(err)
		}
		hours = append(hours, webHourRow{website.ID, at.UTC(), int64(p.Y), int64(series.Sessions[i].Y)})
	}
	if len(hours) < 10 || !slices.Equal(got.Hours, hours) {
		t.Errorf("hours = %+v\nUmami   %+v", got.Hours, hours)
	}

	var dimensions webDay
	for _, dimension := range []string{"referrer", "country", "device", "browser", "event"} {
		var points []point
		umamiCall(t, login.Token, http.MethodGet, path+"/metrics?"+span+"&limit=500&type="+dimension, nil, &points)
		if len(points) < 2 {
			t.Errorf("%s: %d values in Umami, the test needs at least 2", dimension, len(points))
		}
		for _, p := range points {
			dimensions.Dimensions = append(dimensions.Dimensions, webDimensionRow{website.ID, dimension, p.X, int64(p.Y)})
		}
	}
	var wallets []struct {
		Value string
		Total umamiInt
	}
	umamiCall(t, login.Token, http.MethodGet, path+"/event-data/values?"+span+"&eventName=wallet_selected&propertyName=wallet", nil, &wallets)
	for _, v := range wallets {
		dimensions.Dimensions = append(dimensions.Dimensions, webDimensionRow{website.ID, "wallet", v.Value, int64(v.Total)})
	}
	dimensions.normalize()
	if len(wallets) < 2 || !slices.Equal(got.Dimensions, dimensions.Dimensions) {
		t.Errorf("dimensions = %+v\nUmami        %+v", got.Dimensions, dimensions.Dimensions)
	}
}

// The visitor erasure on the real Umami schema: every column the search reads
// exists, and the rows of the session leave every table the gateway fills.
func TestE2EEraseVisitor(t *testing.T) {
	ctx := context.Background()
	db, err := pgxpool.New(ctx, envOr("UMAMI_DATABASE_URL", "postgres://umami:umami@127.0.0.1:5432/umami"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	website, at := pgtest.NewUUID(t), time.Now().UTC()
	tables := []string{"event_data", "revenue", "website_event", "session"}
	t.Cleanup(func() {
		for _, table := range tables {
			_, _ = db.Exec(ctx, "DELETE FROM "+table+" WHERE website_id = $1", website)
		}
	})
	for _, path := range []string{"/profile/maria", "/profile/mariana"} {
		session, event := pgtest.NewUUID(t), pgtest.NewUUID(t)
		exec("INSERT INTO session (session_id, website_id, created_at) VALUES ($1, $2, $3)", session, website, at)
		exec(`INSERT INTO website_event (event_id, website_id, session_id, visit_id, created_at, url_path, event_type)
			VALUES ($1, $2, $3, $4, $5, $6, 1)`, event, website, session, pgtest.NewUUID(t), at, path)
		exec(`INSERT INTO event_data (event_data_id, website_id, website_event_id, data_key, string_value, data_type, created_at)
			VALUES ($1, $2, $3, 'plan', 'pro', 1, $4)`, pgtest.NewUUID(t), website, event, at)
		exec(`INSERT INTO revenue (revenue_id, website_id, session_id, event_id, event_name, currency, revenue, created_at)
			VALUES ($1, $2, $3, $4, 'paid', 'USD', 1, $5)`, pgtest.NewUUID(t), website, session, event, at)
	}
	q, err := newEraseQuery("/profile/maria")
	if err != nil {
		t.Fatal(err)
	}
	var r eraseResult
	if err := eraseSessions(ctx, db, []string{website}, q, true, &r); err != nil {
		t.Fatal(err)
	}
	if r.Sessions != 1 || r.Events != 1 || r.Stored != 2 {
		t.Errorf("erased = %+v; want 1 of 2 sessions with 1 event", r)
	}
	for _, table := range tables {
		var n int
		if err := db.QueryRow(ctx, "SELECT count(*) FROM "+table+" WHERE website_id = $1", website).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Errorf("%s: %d rows left, want the other visitor's", table, n)
		}
	}
}

// The erasure asked from the script, on the real Umami schema: the session is
// found by the token in session.distinct_id and leaves every table.
func TestE2EEraseQueuedSessions(t *testing.T) {
	ctx := context.Background()
	db, err := pgxpool.New(ctx, envOr("UMAMI_DATABASE_URL", "postgres://umami:umami@127.0.0.1:5432/umami"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	website, at := pgtest.NewUUID(t), time.Now().UTC()
	tables := []string{"event_data", "revenue", "website_event", "session"}
	t.Cleanup(func() {
		for _, table := range tables {
			_, _ = db.Exec(ctx, "DELETE FROM "+table+" WHERE website_id = $1", website)
		}
	})
	for _, token := range []string{"token-asked", "token-other"} {
		session, event := pgtest.NewUUID(t), pgtest.NewUUID(t)
		exec("INSERT INTO session (session_id, website_id, distinct_id, created_at) VALUES ($1, $2, $3, $4)", session, website, token, at)
		exec(`INSERT INTO website_event (event_id, website_id, session_id, visit_id, created_at, url_path, event_type)
			VALUES ($1, $2, $3, $4, $5, '/', 1)`, event, website, session, pgtest.NewUUID(t), at)
		exec(`INSERT INTO event_data (event_data_id, website_id, website_event_id, data_key, string_value, data_type, created_at)
			VALUES ($1, $2, $3, 'plan', 'pro', 1, $4)`, pgtest.NewUUID(t), website, event, at)
		exec(`INSERT INTO revenue (revenue_id, website_id, session_id, event_id, event_name, currency, revenue, created_at)
			VALUES ($1, $2, $3, $4, 'paid', 'USD', 1, $5)`, pgtest.NewUUID(t), website, session, event, at)
	}
	erased, err := eraseQueuedSessions(ctx, db, []erasureRequest{{website, "token-asked", utcDay(at)}, {website, "token-nobody", utcDay(at)}})
	if err != nil {
		t.Fatal(err)
	}
	if want := []erasedSite{{website, 1, 1}}; !slices.Equal(erased, want) {
		t.Errorf("erased = %+v, want %+v", erased, want)
	}
	for _, table := range tables {
		var n int
		if err := db.QueryRow(ctx, "SELECT count(*) FROM "+table+" WHERE website_id = $1", website).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 1 {
			t.Errorf("%s: %d rows left, want the other visitor's", table, n)
		}
	}
}
