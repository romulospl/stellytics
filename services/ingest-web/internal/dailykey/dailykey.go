// Package dailykey makes the visitor token that the gateway sends to Umami in
// the event's `id` field, so that Umami's session ID depends on a random key
// that exists only in this process and only for one UTC day.
//
// Without it, Umami derives the session ID from the site, the truncated IP,
// the User-Agent, a salt computed from the date and APP_SECRET: whoever holds
// the secret can recompute the ID of a visitor at any later time. With the
// token mixed in, a past session ID cannot be recomputed once the day's key is
// gone, so stored events cannot be tied back to a person (RFP 3.2: minimize
// the set of users who can exercise the right to erasure).
//
// The key is 32 random bytes, drawn at start and at each UTC day boundary. It
// never derives from a durable secret or from the date, is never logged or
// written anywhere, and the previous one is wiped at rotation. A restart draws
// a new key: the visitors of that day may then be counted twice.
package dailykey

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"net/netip"
	"sync"
	"time"
)

// tokenBytes is how much of the HMAC goes into the token: 24 bytes are 32
// base64url characters, under the 50 that Umami keeps (FIELD_LENGTH.distinctId).
const tokenBytes = 24

// Keys holds the key of the current UTC day. It is safe for concurrent use.
type Keys struct {
	mu  sync.Mutex
	now func() time.Time
	day string // UTC date of key, YYYY-MM-DD
	key []byte
}

// New returns Keys that follow the system clock.
func New() *Keys { return &Keys{now: time.Now} }

// maxWait caps how long Run sleeps, so that a clock change or a suspended host
// delays the rotation by at most this much.
const maxWait = time.Minute

// Run replaces the key at each UTC midnight, until ctx ends. Without it the
// key of a day would stay in memory until the first event of the next one,
// which on a quiet instance can take hours.
func (k *Keys) Run(ctx context.Context) {
	for {
		k.mu.Lock()
		k.rotate()
		now := k.now().UTC()
		k.mu.Unlock()
		midnight := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
		select {
		case <-ctx.Done():
			return
		case <-time.After(min(midnight.Sub(now), maxWait)):
		}
	}
}

// rotate wipes the key and draws a new one if the UTC day has changed. The
// caller holds mu.
func (k *Keys) rotate() {
	day := k.now().UTC().Format(time.DateOnly)
	if day == k.day {
		return
	}
	clear(k.key)
	k.key = make([]byte, 32)
	// crypto/rand.Read never returns an error: it aborts the program if the
	// system has no entropy.
	_, _ = rand.Read(k.key)
	k.day = day
}

// Token returns the visitor token of the current UTC day: the same site,
// truncated IP and User-Agent give the same token until the day ends, and an
// unrelated one after that.
func (k *Keys) Token(site string, truncatedIP netip.Addr, userAgent string) string {
	token, _ := k.TokenOn(site, truncatedIP, userAgent)
	return token
}

// TokenOn returns the same token together with the UTC day it belongs to
// (YYYY-MM-DD), for whoever must find the sessions of that day by it (package
// erase).
func (k *Keys) TokenOn(site string, truncatedIP netip.Addr, userAgent string) (token, day string) {
	k.mu.Lock()
	k.rotate()
	day = k.day
	m := hmac.New(sha256.New, k.key)
	k.mu.Unlock()

	// Each field goes with its length, so that neighbouring fields cannot be
	// confused with one another.
	for _, f := range [...]string{"v1", site, day, truncatedIP.String(), userAgent} {
		var n [4]byte
		binary.BigEndian.PutUint32(n[:], uint32(len(f)))
		m.Write(n[:])
		m.Write([]byte(f))
	}
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil)[:tokenBytes]), day
}
