package main

// Erasure asked by the visitor from the script (decision 0021): what is queued,
// who may ask, and that the answer says nothing about anyone's visits.

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/romulospl/stellytics/services/ingest-web/internal/dailykey"
	"github.com/romulospl/stellytics/services/ingest-web/internal/limit"
)

const siteOrigin = "https://www.example.org"

type queued struct{ website, token, day string }

// fakeErasures knows the domain of the active site and records the requests.
type fakeErasures struct {
	mu     sync.Mutex
	queue  []queued
	failAt string // "domain" or "enqueue"
}

func (f *fakeErasures) Domain(_ context.Context, website string) (string, error) {
	if f.failAt == "domain" {
		return "", errors.New("database down")
	}
	if website == activeSite {
		return "example.org", nil
	}
	return "", nil
}

func (f *fakeErasures) Enqueue(_ context.Context, website, token, day string) error {
	if f.failAt == "enqueue" {
		return errors.New("database down")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queue = append(f.queue, queued{website, token, day})
	return nil
}

func (f *fakeErasures) queued() []queued {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]queued(nil), f.queue...)
}

type eraseSetup struct {
	setup
	erasures *fakeErasures
	keys     *dailykey.Keys
}

func newEraseSetup(t *testing.T, opts ...func(*gateway)) eraseSetup {
	t.Helper()
	erasures, keys := &fakeErasures{}, dailykey.New()
	s := newSetup(t, append([]func(*gateway){func(g *gateway) {
		g.erasures = erasures
		g.eraseLimits = limit.New(1000, 1000, time.Minute)
		g.token = keys.TokenOn
	}}, opts...)...)
	return eraseSetup{s, erasures, keys}
}

func eraseBody(website string) string {
	return `{"website":"` + website + `",` + proofField(website) + `}`
}

func postErase(t *testing.T, s setup, contentType, body string, hdr ...string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, s.server.URL+"/x", strings.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("User-Agent", browserUA)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

func TestEraseQueuesTheTokenOfThisBrowser(t *testing.T) {
	s := newEraseSetup(t)
	// The token the events of this browser get today: httptest connects through 127.0.0.1.
	token, day := s.keys.TokenOn(activeSite, netip.MustParseAddr("127.0.0.0"), browserUA)

	// The route does not look at the Sec-GPC header.
	resp, body := postErase(t, s.setup, "text/plain;charset=UTF-8", eraseBody(strings.ToUpper(activeSite)), "Origin", siteOrigin, "Sec-GPC", "1")
	if resp.StatusCode != http.StatusNoContent || body != "" {
		t.Fatalf("status = %d, body = %q; want 204 and nothing", resp.StatusCode, body)
	}
	if c := resp.Header.Get("Set-Cookie"); c != "" {
		t.Errorf("response sets a cookie: %q", c)
	}
	want := []queued{{activeSite, token, day}}
	if got := s.erasures.queued(); len(got) != 1 || got[0] != want[0] {
		t.Fatalf("queued = %+v, want %+v", got, want)
	}
	// Another browser on the same network is another visitor.
	postErase(t, s.setup, "application/json", eraseBody(activeSite), "Origin", siteOrigin, "User-Agent", browserUA+" Edg/140")
	if got := s.erasures.queued(); len(got) != 2 || got[1].token == token {
		t.Errorf("queued = %+v, want a second, different token", got)
	}
}

// Whoever may not ask gets the answer of whoever may, and nothing is queued.
func TestEraseDropsWithTheSameAnswer(t *testing.T) {
	s := newEraseSetup(t)
	ok, okBody := postErase(t, s.setup, "text/plain", eraseBody(activeSite), "Origin", siteOrigin)
	wrongProof := `{"website":"` + activeSite + `",` + proofField(pendingSite) + `}`
	for name, c := range map[string]struct {
		body   string
		origin string
	}{
		"another site's page":      {eraseBody(activeSite), "https://evil.example"},
		"a lookalike domain":       {eraseBody(activeSite), "https://example.org.evil.example"},
		"no Origin (not a page)":   {eraseBody(activeSite), ""},
		"opaque Origin":            {eraseBody(activeSite), "null"},
		"site that does not exist": {eraseBody(pendingSite), siteOrigin},
		"proof of another site":    {wrongProof, siteOrigin},
		"no proof":                 {`{"website":"` + activeSite + `"}`, siteOrigin},
	} {
		t.Run(name, func(t *testing.T) {
			var hdr []string
			if c.origin != "" {
				hdr = []string{"Origin", c.origin}
			}
			resp, body := postErase(t, s.setup, "text/plain", c.body, hdr...)
			if resp.StatusCode != ok.StatusCode || body != okBody {
				t.Errorf("status = %d, body = %q; want the same %d and %q", resp.StatusCode, body, ok.StatusCode, okBody)
			}
			for _, h := range []string{"Content-Type", "Content-Length", "Access-Control-Allow-Origin", "Cache-Control"} {
				if got, want := resp.Header.Get(h), ok.Header.Get(h); got != want {
					t.Errorf("%s = %q, want %q as in the accepted request", h, got, want)
				}
			}
		})
	}
	if n := len(s.erasures.queued()); n != 1 {
		t.Errorf("queued %d requests, want only the accepted one", n)
	}
}

func TestEraseRejectsMalformedRequests(t *testing.T) {
	s := newEraseSetup(t)
	for name, c := range map[string]struct {
		contentType, body string
		want              int
	}{
		"not JSON":      {"text/plain", "website=" + activeSite, http.StatusBadRequest},
		"not a site ID": {"text/plain", `{"website":"1 OR 1=1"}`, http.StatusBadRequest},
		"form":          {"application/x-www-form-urlencoded", eraseBody(activeSite), http.StatusUnsupportedMediaType},
		"too large":     {"text/plain", `{"website":"` + activeSite + `","pad":"` + strings.Repeat("a", maxEraseBody) + `"}`, http.StatusBadRequest},
	} {
		t.Run(name, func(t *testing.T) {
			if resp, _ := postErase(t, s.setup, c.contentType, c.body, "Origin", siteOrigin); resp.StatusCode != c.want {
				t.Errorf("status = %d, want %d", resp.StatusCode, c.want)
			}
		})
	}
	if n := len(s.erasures.queued()); n != 0 {
		t.Errorf("queued %d requests", n)
	}
}

// The route has its own limit per truncated IP, with the production values,
// spent only by the site's own pages: another site's page, with a valid proof,
// cannot use up a visitor's requests.
func TestEraseLimitedPerIP(t *testing.T) {
	if eraseBurst != 5 || eraseEvery != time.Minute {
		t.Fatalf("limit = %d at once, then one every %s; decision 0021 says 5 and a minute", eraseBurst, eraseEvery)
	}
	s := newEraseSetup(t, func(g *gateway) { g.eraseLimits = limit.New(1/eraseEvery.Seconds(), eraseBurst, time.Hour) })
	for range 3 * eraseBurst {
		postErase(t, s.setup, "text/plain", `{"website":"`+activeSite+`"}`, "Origin", siteOrigin)
		postErase(t, s.setup, "text/plain", eraseBody(activeSite), "Origin", "https://evil.example")
		postErase(t, s.setup, "text/plain", eraseBody(pendingSite), "Origin", siteOrigin)
	}
	for i := range eraseBurst {
		if resp, _ := postErase(t, s.setup, "text/plain", eraseBody(activeSite), "Origin", siteOrigin); resp.StatusCode != http.StatusNoContent {
			t.Fatalf("request %d: status = %d, want 204", i+1, resp.StatusCode)
		}
	}
	if resp, _ := postErase(t, s.setup, "text/plain", eraseBody(activeSite), "Origin", siteOrigin); resp.StatusCode != http.StatusTooManyRequests {
		t.Errorf("request beyond the limit: status = %d, want 429", resp.StatusCode)
	}
	if n := len(s.erasures.queued()); n != eraseBurst {
		t.Errorf("queued %d requests, want %d", n, eraseBurst)
	}
	// The events of the same IP are not affected.
	if resp := post(t, s.setup, "text/plain", eventBody(activeSite)); resp.StatusCode != http.StatusNoContent {
		t.Errorf("event after the erasure limit: status = %d, want 204", resp.StatusCode)
	}
}

// A database failure answers 503, and the log carries neither the token nor
// the IP nor the User-Agent.
func TestEraseDatabaseFailureLogsNoVisitor(t *testing.T) {
	for _, failAt := range []string{"domain", "enqueue"} {
		t.Run(failAt, func(t *testing.T) {
			var logs bytes.Buffer
			var mu sync.Mutex
			s := newEraseSetup(t, func(g *gateway) {
				g.log = slog.New(slog.NewJSONHandler(lockedWriter{&mu, &logs}, &slog.HandlerOptions{Level: slog.LevelDebug}))
			})
			s.erasures.failAt = failAt
			resp, _ := postErase(t, s.setup, "text/plain", eraseBody(activeSite), "Origin", siteOrigin)
			if resp.StatusCode != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503", resp.StatusCode)
			}
			// A dropped request is logged too (debug).
			postErase(t, s.setup, "text/plain", eraseBody(activeSite), "Origin", "https://evil.example")
			token, _ := s.keys.TokenOn(activeSite, netip.MustParseAddr("127.0.0.0"), browserUA)
			mu.Lock()
			out := logs.String()
			mu.Unlock()
			if out == "" {
				t.Fatal("nothing was logged")
			}
			for _, secret := range []string{token, "127.0.0", "Mozilla", "evil.example"} {
				if strings.Contains(out, secret) {
					t.Errorf("the log carries %q: %s", secret, out)
				}
			}
		})
	}
}

type lockedWriter struct {
	mu *sync.Mutex
	w  io.Writer
}

func (l lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// Without a queue (not configured), the route does not exist.
func TestEraseOffWithoutAQueue(t *testing.T) {
	s := newSetup(t)
	if resp, _ := postErase(t, s, "text/plain", eraseBody(activeSite), "Origin", siteOrigin); resp.StatusCode != http.StatusNotFound {
		t.Errorf("status = %d, want 404", resp.StatusCode)
	}
}
