//go:build e2e

package e2e

// Decision 0018: the gateway fills the event's `id` with a visitor token keyed
// with a random daily key, and Umami mixes it into the session ID. This test
// checks the Umami side on the real v3.4.1: the token reaches
// session.distinct_id, the same visitor keeps one session during the day, and
// a different visitor gets another one. Like the privacy test, it needs the
// gateway to trust the test's X-Forwarded-For (INGEST_TRUSTED_PROXIES).

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestVisitorTokenGroupsSession(t *testing.T) {
	ctx := context.Background()
	token := umamiLogin(t)
	websiteID := umamiCreateWebsite(t, token)
	t.Cleanup(func() { umamiDo(t, token, http.MethodDelete, "/api/websites/"+websiteID, nil, nil) })

	stellytics := connect(t, stellyticsDB)
	umami := connect(t, umamiDB)
	registerSite(t, stellytics, websiteID)

	// Two page views from one visitor, one from another.
	for _, ev := range []struct{ path, ip string }{
		{"/a", "8.8.8.77"}, {"/b", "8.8.8.77"}, {"/a", "1.1.1.77"},
	} {
		if code := sendEvent(t, websiteID, ev.path, "X-Forwarded-For", ev.ip); code != http.StatusNoContent {
			t.Fatalf("event from %s: status = %d, want 204", ev.ip, code)
		}
	}

	type session struct {
		DistinctID string
		Events     int
	}
	var sessions []session
	deadline := time.Now().Add(60 * time.Second)
	for {
		rows, err := umami.Query(ctx, `
			SELECT coalesce(s.distinct_id, ''), count(e.event_id)::int
			FROM session s LEFT JOIN website_event e USING (session_id)
			WHERE s.website_id = $1
			GROUP BY s.session_id, s.distinct_id
			ORDER BY 2 DESC`, websiteID)
		if err != nil {
			t.Fatal(err)
		}
		if sessions, err = pgx.CollectRows(rows, pgx.RowToStructByPos[session]); err != nil {
			t.Fatal(err)
		}
		total := 0
		for _, s := range sessions {
			total += s.Events
		}
		if total >= 3 || time.Now().After(deadline) {
			break
		}
		time.Sleep(time.Second)
	}

	if len(sessions) != 2 {
		t.Fatalf("sessions = %+v, want 2 (one per visitor)", sessions)
	}
	if sessions[0].Events != 2 || sessions[1].Events != 1 {
		t.Errorf("events per session = %d and %d, want 2 and 1", sessions[0].Events, sessions[1].Events)
	}
	for _, s := range sessions {
		if len(s.DistinctID) != 32 {
			t.Errorf("distinct_id = %q, want the gateway's 32-character token", s.DistinctID)
		}
	}
	if sessions[0].DistinctID == sessions[1].DistinctID {
		t.Error("two visitors got the same token")
	}
}
