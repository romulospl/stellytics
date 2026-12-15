// Package optin tells whether the visitor's country asks for consent before
// the visit is measured (decision 0022, RFP 3.2: state the jurisdictions where
// the solution would not be compliant without opt-in). It applies the table in
// docs/privacy.md, section 8.2, to a site whose tag has data-consent="auto".
//
// The country comes from the truncated IP, in memory, with the GeoLite2 City
// database that ships in the Umami image, the one Umami itself uses for the
// country statistics. Only the answer leaves this package: the country is not
// returned, stored or logged.
package optin

import (
	"net/netip"

	"github.com/oschwald/maxminddb-golang/v2"
)

// withoutOptIn are the jurisdictions with "Yes" in docs/privacy.md, section
// 8.2, as ISO 3166 codes; the test compares the two. Everything else needs
// opt-in: the countries with "No", the ones nobody checked (a territory with a
// code of its own, such as RE, is one of them) and an IP with no country.
var withoutOptIn = map[string]bool{
	"BR":    true, // Brazil
	"CH":    true, // Switzerland
	"ES":    true, // Spain
	"FR":    true, // France
	"GB":    true, // United Kingdom
	"IT":    true, // Italy
	"NL":    true, // Netherlands
	"US-CA": true, // California; the other states were not checked
}

// Rule answers for an IP. The zero value knows no country, so it always asks
// for opt-in.
type Rule struct {
	// lookup returns the ISO codes of the country and of its first
	// subdivision, empty when unknown.
	lookup func(netip.Addr) (country, subdivision string)
}

// Open reads the database at path. On error the Rule returned is the zero
// value, safe to use.
func Open(path string) (Rule, error) {
	db, err := maxminddb.Open(path)
	if err != nil {
		return Rule{}, err
	}
	return New(func(ip netip.Addr) (string, string) {
		var record struct {
			Country struct {
				ISOCode string `maxminddb:"iso_code"`
			} `maxminddb:"country"`
			Subdivisions []struct {
				ISOCode string `maxminddb:"iso_code"`
			} `maxminddb:"subdivisions"`
		}
		if err := db.Lookup(ip).Decode(&record); err != nil {
			return "", ""
		}
		if len(record.Subdivisions) == 0 {
			return record.Country.ISOCode, ""
		}
		return record.Country.ISOCode, record.Subdivisions[0].ISOCode
	}), nil
}

// New returns a Rule with another source for the country, for the tests.
func New(lookup func(netip.Addr) (country, subdivision string)) Rule { return Rule{lookup: lookup} }

// Required tells whether a visitor with this truncated IP must accept before
// being measured.
func (r Rule) Required(ip netip.Addr) bool {
	if r.lookup == nil {
		return true
	}
	country, subdivision := r.lookup(ip)
	return !withoutOptIn[country] && !withoutOptIn[country+"-"+subdivision]
}
