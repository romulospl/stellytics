//go:build e2e

package e2e

// Decision 0021: a visitor asks, from the site's own page, to erase their
// visits of the day. This test checks the link the whole thing rests on, on
// the real gateway and Umami v3.4.1: the request the gateway queues carries
// the same token Umami stored in that visitor's session, and only theirs. The
// rollup job erases by that token (its own tests cover it); if it runs while
// this test waits, the session is already gone, which is accepted too. Like
// the privacy test, it needs the gateway to trust the test's X-Forwarded-For.

import (
	"context"
	"fmt"
	"math/rand/v2"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func requestErasure(t *testing.T, websiteID, origin, ip string) int {
	t.Helper()
	token, nonce := solveChallenge(t, websiteID)
	body := fmt.Sprintf(`{"website":%q,"p":{"t":%q,"n":%q}}`, websiteID, token, nonce)
	req, _ := http.NewRequest(http.MethodPost, gatewayURL+"/x", strings.NewReader(body))
	req.Header.Set("Content-Type", "text/plain;charset=UTF-8")
	req.Header.Set("User-Agent", browserUA)
	req.Header.Set("X-Forwarded-For", ip)
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func TestVisitorErasureRequest(t *testing.T) {
	ctx := context.Background()
	token := umamiLogin(t)
	websiteID := umamiCreateWebsite(t, token)
	t.Cleanup(func() { umamiDo(t, token, http.MethodDelete, "/api/websites/"+websiteID, nil, nil) })

	stellytics := connect(t, stellyticsDB)
	umami := connect(t, umamiDB)
	registerSite(t, stellytics, websiteID) // domain e2e.example
	t.Cleanup(func() {
		_, _ = stellytics.Exec(context.Background(), "DELETE FROM visitor_erasure_request WHERE umami_website_id = $1", websiteID)
	})

	// A network of their own per run, so that repeated runs do not meet the
	// route's limit per truncated IP.
	asking := fmt.Sprintf("8.%d.%d.77", rand.IntN(256), rand.IntN(256))
	other := fmt.Sprintf("9.%d.%d.77", rand.IntN(256), rand.IntN(256))
	for _, ip := range []string{asking, asking, other} {
		if code := sendEvent(t, websiteID, "/", "X-Forwarded-For", ip); code != http.StatusNoContent {
			t.Fatalf("event from %s: status = %d, want 204", ip, code)
		}
	}
	// The token of each visitor, as Umami stored it: the one with two events asks.
	tokens := func() (askingToken, otherToken string) {
		rows, err := umami.Query(ctx, `SELECT s.distinct_id, count(e.event_id)::int FROM session s
			JOIN website_event e USING (session_id) WHERE s.website_id = $1 GROUP BY 1`, websiteID)
		if err != nil {
			t.Fatal(err)
		}
		type row struct {
			Token  string
			Events int
		}
		found, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range found {
			if r.Events == 2 {
				askingToken = r.Token
			} else if r.Events == 1 {
				otherToken = r.Token
			}
		}
		return askingToken, otherToken
	}
	var askingToken, otherToken string
	for deadline := time.Now().Add(60 * time.Second); ; time.Sleep(time.Second) {
		if askingToken, otherToken = tokens(); (askingToken != "" && otherToken != "") || time.Now().After(deadline) {
			break
		}
	}
	if askingToken == "" || otherToken == "" {
		t.Fatal("the events did not reach Umami as two sessions")
	}

	queued := func() []string {
		rows, err := stellytics.Query(ctx, "SELECT token FROM visitor_erasure_request WHERE umami_website_id = $1", websiteID)
		if err != nil {
			t.Fatal(err)
		}
		found, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		return found
	}

	// Another site's page, or no page at all, asks for the other visitor:
	// the same answer, and nothing queued.
	for _, origin := range []string{"https://evil.example", ""} {
		if code := requestErasure(t, websiteID, origin, other); code != http.StatusNoContent {
			t.Errorf("origin %q: status = %d, want 204", origin, code)
		}
	}
	if q := queued(); len(q) != 0 {
		t.Fatalf("requests from another origin were queued: %d", len(q))
	}

	if code := requestErasure(t, websiteID, "https://www.e2e.example", asking); code != http.StatusNoContent {
		t.Fatalf("erasure request: status = %d, want 204", code)
	}
	q := queued()
	switch {
	case len(q) == 1 && q[0] == askingToken:
		// Queued with the token of the visitor who asked.
	case len(q) == 0:
		// The job already took it: the asking visitor's session must be gone.
		if a, o := tokens(); a != "" || o == "" {
			t.Errorf("queue empty, but the sessions are not as after an erasure (asking %q, other %q)", a, o)
		}
	default:
		t.Errorf("queued tokens do not match the asking visitor's session (%d queued)", len(q))
	}
	if _, o := tokens(); o != otherToken {
		t.Error("the other visitor's session changed")
	}
}
