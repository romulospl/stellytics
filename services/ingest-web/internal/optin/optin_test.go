package optin

import (
	"maps"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"testing"
)

func TestRequired(t *testing.T) {
	for _, c := range []struct {
		country, subdivision string
		want                 bool
	}{
		{"FR", "IDF", false},
		{"BR", "", false},
		{"US", "CA", false},
		{"DE", "BE", true},
		{"PT", "", true},
		{"US", "NY", true},
		{"US", "", true},
		{"RE", "", true},   // a French territory with its own code: not checked
		{"CA", "", true},   // Canada is not California
		{"IN", "CA", true}, // nor is a subdivision CA elsewhere
		{"", "", true},
	} {
		r := Rule{lookup: func(netip.Addr) (string, string) { return c.country, c.subdivision }}
		if got := r.Required(netip.MustParseAddr("203.0.113.0")); got != c.want {
			t.Errorf("%s-%s: opt-in required = %v, want %v", c.country, c.subdivision, got, c.want)
		}
	}
}

// Without a database nobody is taken to be in a country that needs no opt-in.
func TestNoDatabaseRequiresOptIn(t *testing.T) {
	rule, err := Open(filepath.Join(t.TempDir(), "missing.mmdb"))
	if err == nil {
		t.Error("a missing database must be reported")
	}
	if !rule.Required(netip.MustParseAddr("203.0.113.0")) || !(Rule{}).Required(netip.Addr{}) {
		t.Error("without a database, opt-in must be required")
	}
}

// The code applies exactly the positions the privacy document publishes.
func TestMatchesPrivacyDocument(t *testing.T) {
	doc, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "docs", "privacy.md"))
	if err != nil {
		t.Fatal(err)
	}
	codes := map[string]string{
		"Brazil": "BR", "California": "US-CA", "France": "FR", "Italy": "IT", "Netherlands": "NL",
		"Spain": "ES", "Switzerland": "CH", "United Kingdom": "GB", "Germany": "DE", "Rest of the EU/EEA": "",
	}
	table := map[string]bool{}
	rows := regexp.MustCompile(`(?m)^\| \*\*([^*]+)\*\* \| \*\*(Yes|No|Treated as no)\*\*`).FindAllStringSubmatch(string(doc), -1)
	for _, row := range rows {
		code, known := codes[row[1]]
		if !known {
			t.Errorf("%s is in the table of docs/privacy.md, section 8.2, and not in this test", row[1])
		}
		if row[2] == "Yes" {
			table[code] = true
		}
	}
	if len(rows) != len(codes) {
		t.Errorf("read %d rows of the table, want %d", len(rows), len(codes))
	}
	if !maps.Equal(table, withoutOptIn) {
		t.Errorf("docs/privacy.md says no opt-in for %v, the code for %v", table, withoutOptIn)
	}
}
