//go:build e2e

package e2e

// Decision 0022: with data-consent="auto" the gateway tells the script whether
// the visitor's country needs opt-in. This test checks it with the real
// GeoLite2 City database, copied from the Umami image by the geo-db service.
// Like the privacy test, it needs the gateway to trust the test's
// X-Forwarded-For (INGEST_TRUSTED_PROXIES).

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestOptInByCountry(t *testing.T) {
	for _, v := range []struct {
		where, ip string
		want      int
	}{
		{"France", "80.67.169.12", 0},
		{"Spain", "130.206.1.2", 0},
		{"Italy", "193.206.1.2", 0},
		{"Netherlands", "145.100.1.2", 0},
		{"United Kingdom", "212.58.244.20", 0},
		{"Switzerland", "130.59.1.2", 0},
		{"Brazil", "200.160.2.3", 0},
		{"California", "128.32.1.2", 0},
		{"Massachusetts", "18.9.22.69", 1},
		{"Germany", "141.20.1.2", 1},
		{"Germany, IPv6", "2001:638::1", 1},
		{"Portugal", "193.136.1.2", 1},
		{"Japan", "133.11.1.2", 1},
		{"private network", "10.1.2.3", 1},
	} {
		t.Run(v.where, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodGet, gatewayURL+"/c?o=1&s=6f1c2b9e-3a4d-4c8e-9f00-1234567890ab", nil)
			req.Header.Set("X-Forwarded-For", v.ip)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			var body struct{ O *int }
			if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&body) != nil || body.O == nil {
				t.Fatalf("status = %d, no answer about opt-in", resp.StatusCode)
			}
			if *body.O != v.want {
				t.Errorf("opt-in needed = %d, want %d", *body.O, v.want)
			}
		})
	}
}
