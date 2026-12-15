package erase

import "testing"

func TestFromSite(t *testing.T) {
	for _, c := range []struct {
		origin, domain string
		want           bool
	}{
		{"https://example.org", "example.org", true},
		{"https://www.example.org", "example.org", true},
		{"https://example.org", "www.example.org", true},
		{"https://EXAMPLE.org:8443", "example.org", true},
		{"https://app.example.org", "example.org", true},
		{"https://app.www.example.org", "www.example.org", true},
		{"https://example.org.", "example.org", true},
		// A sibling of a site registered with "www." is another site.
		{"https://users.example.org", "www.example.org", false},
		{"https://wwwexample.org", "example.org", false},
		{"http://127.0.0.1:4001", "127.0.0.1", true},
		{"http://localhost:3000", "localhost:3000", true},
		// Another site, however alike.
		{"https://evil.example", "example.org", false},
		{"https://example.org.evil.example", "example.org", false},
		{"https://notexample.org", "example.org", false},
		{"https://example.org", "app.example.org", false},
		{"https://example.org@evil.example", "example.org", false},
		// No Origin, an opaque one, or not a web page.
		{"", "example.org", false},
		{"null", "example.org", false},
		{"file://example.org", "example.org", false},
		{"example.org", "example.org", false},
		{"https://example.org", "", false},
	} {
		if got := FromSite(c.origin, c.domain); got != c.want {
			t.Errorf("FromSite(%q, %q) = %v, want %v", c.origin, c.domain, got, c.want)
		}
	}
}
