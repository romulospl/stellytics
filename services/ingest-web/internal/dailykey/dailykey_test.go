package dailykey

import (
	"bytes"
	"context"
	"net/netip"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const (
	siteA = "11111111-1111-1111-1111-111111111111"
	siteB = "22222222-2222-2222-2222-222222222222"
	ua    = "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0"
)

var ip = netip.MustParseAddr("203.0.113.0")

func at(day, hour int) func() time.Time {
	return func() time.Time { return time.Date(2026, 12, day, hour, 0, 0, 0, time.UTC) }
}

func TestSameDaySameToken(t *testing.T) {
	k := &Keys{now: at(14, 10)}
	a := k.Token(siteA, ip, ua)
	k.now = at(14, 23)
	if b := k.Token(siteA, ip, ua); a != b {
		t.Fatalf("same visitor, same day: %q != %q", a, b)
	}
	if len(a) != 32 {
		t.Errorf("token has %d characters, want 32", len(a))
	}
}

func TestTokenOnGivesTheSameTokenAndItsDay(t *testing.T) {
	k := &Keys{now: at(14, 23)}
	token, day := k.TokenOn(siteA, ip, ua)
	if token != k.Token(siteA, ip, ua) || day != "2026-12-14" {
		t.Errorf("TokenOn = %q, %q; want the token of Token and 2026-12-14", token, day)
	}
	k.now = at(15, 0)
	if next, day := k.TokenOn(siteA, ip, ua); next == token || day != "2026-12-15" {
		t.Errorf("next day: TokenOn = %q, %q", next, day)
	}
}

func TestInputsSeparateTokens(t *testing.T) {
	k := &Keys{now: at(14, 10)}
	base := k.Token(siteA, ip, ua)
	for name, got := range map[string]string{
		"site":       k.Token(siteB, ip, ua),
		"ip":         k.Token(siteA, netip.MustParseAddr("198.51.100.0"), ua),
		"user agent": k.Token(siteA, ip, ua+" Edg/140"),
	} {
		if got == base {
			t.Errorf("a different %s must give a different token", name)
		}
	}
}

func TestRotatesAtUTCMidnight(t *testing.T) {
	k := &Keys{now: at(14, 23)}
	before := k.Token(siteA, ip, ua)
	old := k.key
	k.now = at(15, 0)
	after := k.Token(siteA, ip, ua)
	if before == after {
		t.Fatal("the token must change on the next UTC day")
	}
	if !bytes.Equal(old, make([]byte, 32)) {
		t.Fatal("the previous key must be wiped")
	}
	if bytes.Equal(k.key, make([]byte, 32)) {
		t.Fatal("the new key must not be zero")
	}
}

// With no event at all, the key of the day is wiped at UTC midnight.
func TestRunRotatesWithoutEvents(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		// synctest starts at a UTC midnight.
		time.Sleep(22 * time.Hour)
		k := New()
		k.Token(siteA, ip, ua)
		old := k.key
		go k.Run(ctx)

		time.Sleep(2*time.Hour - time.Second)
		synctest.Wait()
		if bytes.Equal(old, make([]byte, 32)) {
			t.Fatal("the key was wiped before midnight")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if !bytes.Equal(old, make([]byte, 32)) {
			t.Fatal("the key must be wiped at midnight, with no event")
		}
		if k.day != "2000-01-02" || bytes.Equal(k.key, old) {
			t.Fatalf("no new key for the new day: day %s", k.day)
		}
	})
}

// Two processes (or one process after a restart) never share a key.
func TestKeysAreIndependent(t *testing.T) {
	a := (&Keys{now: at(14, 10)}).Token(siteA, ip, ua)
	b := (&Keys{now: at(14, 10)}).Token(siteA, ip, ua)
	if a == b {
		t.Fatal("independent keys gave the same token")
	}
}

func TestConcurrentUse(t *testing.T) {
	k := New()
	want := k.Token(siteA, ip, ua)
	var wg sync.WaitGroup
	for range 50 {
		wg.Go(func() {
			if got := k.Token(siteA, ip, ua); got != want {
				t.Errorf("got %q, want %q", got, want)
			}
		})
	}
	wg.Wait()
}
