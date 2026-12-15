package relay

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
)

func TestIsUUID(t *testing.T) {
	for s, want := range map[string]bool{
		"6f1c2b9e-3a4d-4c8e-9f00-1234567890ab": true,
		"6F1C2B9E-3A4D-4C8E-9F00-1234567890AB": true,
		"6f1c2b9e3a4d4c8e9f001234567890ab":     false,
		"6f1c2b9e-3a4d-4c8e-9f00-1234567890ag": false,
		"":                                     false,
	} {
		if IsUUID(s) != want {
			t.Errorf("IsUUID(%q) != %v", s, want)
		}
	}
}

func TestDecodeLowercasesWebsite(t *testing.T) {
	ev, err := Decode(strings.NewReader(`{"type":"event","payload":{"website":"6F1C2B9E-3A4D-4C8E-9F00-1234567890AB","url":"/"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if ev.Payload.Website != "6f1c2b9e-3a4d-4c8e-9f00-1234567890ab" {
		t.Errorf("website = %s", ev.Payload.Website)
	}
}

func TestSendWithoutUserAgent(t *testing.T) {
	var gotUA []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUA = r.Header.Values("User-Agent")
	}))
	defer srv.Close()
	base, _ := url.Parse(srv.URL)
	c := NewClient(base, "x-stellytics-client-ip", srv.Client())
	ev := Event{Type: "event", Payload: Payload{Website: "6f1c2b9e-3a4d-4c8e-9f00-1234567890ab", URL: "/"}}
	if err := c.Send(context.Background(), ev, "", netip.MustParseAddr("203.0.113.0")); err != nil {
		t.Fatal(err)
	}
	// Without a client User-Agent, nothing is made up (not even
	// "Go-http-client").
	if len(gotUA) != 0 {
		t.Errorf("User-Agent sent = %q", gotUA)
	}
}

func TestSendUpstreamError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()
	base, _ := url.Parse(srv.URL + "/umami/")
	c := NewClient(base, "x-stellytics-client-ip", srv.Client())
	err := c.Send(context.Background(), Event{Type: "event"}, "ua", netip.MustParseAddr("203.0.113.0"))
	if ue, ok := errors.AsType[*UpstreamError](err); !ok || ue.Status != 500 {
		t.Errorf("err = %v", err)
	}
}

func TestHeartbeat(t *testing.T) {
	status := http.StatusOK
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.WriteHeader(status)
	}))
	defer srv.Close()
	base, _ := url.Parse(srv.URL + "/umami/")
	c := NewClient(base, "x-stellytics-client-ip", srv.Client())
	if err := c.Heartbeat(context.Background()); err != nil || gotPath != "/umami/api/heartbeat" {
		t.Errorf("Heartbeat = %v, path %q", err, gotPath)
	}
	status = http.StatusServiceUnavailable
	if ue, ok := errors.AsType[*UpstreamError](c.Heartbeat(context.Background())); !ok || ue.Status != 503 {
		t.Errorf("Heartbeat with 503 did not return UpstreamError")
	}
}

// The gateway's visitor token goes in the payload's `id`; an `id` sent by the
// client never does.
func TestSendVisitorToken(t *testing.T) {
	var got struct {
		Payload map[string]any `json:"payload"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.Payload = nil
		_ = json.NewDecoder(r.Body).Decode(&got)
	}))
	defer srv.Close()
	base, _ := url.Parse(srv.URL)
	const site = "6f1c2b9e-3a4d-4c8e-9f00-1234567890ab"
	ev, err := Decode(strings.NewReader(`{"type":"event","payload":{"website":"` + site + `","url":"/a","id":"from-client"}}`))
	if err != nil {
		t.Fatal(err)
	}
	ip := netip.MustParseAddr("203.0.113.0")

	plain := NewClient(base, "x-stellytics-client-ip", srv.Client())
	if err := plain.Send(context.Background(), ev, "ua", ip); err != nil {
		t.Fatal(err)
	}
	if id, ok := got.Payload["id"]; ok {
		t.Errorf("without a token, id must be absent; got %v", id)
	}

	var args []string
	withToken := NewClient(base, "x-stellytics-client-ip", srv.Client()).
		WithVisitorToken(func(s string, a netip.Addr, ua string) string {
			args = []string{s, a.String(), ua}
			return "daily-token"
		})
	if err := withToken.Send(context.Background(), ev, "ua", ip); err != nil {
		t.Fatal(err)
	}
	if got.Payload["id"] != "daily-token" {
		t.Errorf("id = %v, want the gateway token", got.Payload["id"])
	}
	if got.Payload["url"] != "/a" || got.Payload["website"] != site {
		t.Errorf("the other payload fields must be kept: %v", got.Payload)
	}
	if want := []string{site, "203.0.113.0", "ua"}; strings.Join(args, "|") != strings.Join(want, "|") {
		t.Errorf("token called with %v, want %v", args, want)
	}
}

// The page title is accepted from the script but never relayed to Umami.
func TestSendDropsTitle(t *testing.T) {
	var got struct {
		Payload map[string]any `json:"payload"`
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
	}))
	defer srv.Close()
	base, _ := url.Parse(srv.URL)
	ev, err := Decode(strings.NewReader(`{"type":"event","payload":{"website":"6f1c2b9e-3a4d-4c8e-9f00-1234567890ab",` +
		`"url":"/profile","title":"Maria Silva - profile","language":"pt-BR"}}`))
	if err != nil {
		t.Fatal(err)
	}
	c := NewClient(base, "x-stellytics-client-ip", srv.Client())
	if err := c.Send(context.Background(), ev, "ua", netip.MustParseAddr("203.0.113.0")); err != nil {
		t.Fatal(err)
	}
	if title, ok := got.Payload["title"]; ok {
		t.Errorf("title relayed to Umami: %v", title)
	}
	if got.Payload["url"] != "/profile" || got.Payload["language"] != "pt-BR" {
		t.Errorf("the other fields must be kept: %v", got.Payload)
	}
}
