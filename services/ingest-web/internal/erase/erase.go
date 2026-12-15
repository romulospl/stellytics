// Package erase takes a visitor's own request to erase their visits of the
// day (decision 0021, RFP 3.2).
//
// The gateway cannot reach the web events. It leaves a request in the
// stellytics database, through the function visitor_erasure_enqueue, the only
// thing the stellytics_ingest user may do with the queue; services/rollup
// erases the sessions on its next run. The request holds the site and the
// visitor token of the day (package dailykey), never the IP or the User-Agent.
package erase

import (
	"context"
	"errors"
	"net"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// queryTimeout bounds each query, whatever the request's own deadline.
const queryTimeout = 5 * time.Second

// Store reads a site's domain and queues requests.
type Store interface {
	// Domain returns the registered domain of a site, or "" when the site is
	// unknown. A site that no longer accepts ingestion still counts: what it
	// collected is kept for days, and its visitors may ask to erase it.
	Domain(ctx context.Context, websiteID string) (string, error)
	// Enqueue leaves a request for the site and the token of the UTC day
	// (YYYY-MM-DD). Repeating it changes nothing.
	Enqueue(ctx context.Context, websiteID, token, day string) error
}

// PG is the Store in the stellytics database.
type PG struct {
	Pool *pgxpool.Pool
}

// Domain implements Store. It is not cached: the route is rare, and the
// general limit per IP and the JS proof bound how often it is asked.
func (s PG) Domain(ctx context.Context, websiteID string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	var domain string
	err := s.Pool.QueryRow(ctx,
		`SELECT domain FROM ingest_site WHERE umami_website_id = $1`, websiteID,
	).Scan(&domain)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return domain, err
}

// Enqueue implements Store.
func (s PG) Enqueue(ctx context.Context, websiteID, token, day string) error {
	ctx, cancel := context.WithTimeout(ctx, queryTimeout)
	defer cancel()
	_, err := s.Pool.Exec(ctx, `SELECT visitor_erasure_enqueue($1, $2, $3::date)`, websiteID, token, day)
	return err
}

// FromSite tells whether a request with this Origin header came from a page of
// the site: the registered domain itself, the same name with or without
// "www.", or a subdomain of the registered domain. Nothing wider: a site
// registered as www.example.org does not take requests from
// other.example.org. A browser always sends Origin on a cross-origin POST and a page
// cannot change it, so another site cannot make a visitor's browser ask for
// the erasure of their visits here.
func FromSite(origin, domain string) bool {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return false
	}
	host := normalize(u.Hostname())
	if h, _, err := net.SplitHostPort(domain); err == nil {
		domain = h
	}
	domain = normalize(domain)
	if host == "" || domain == "" {
		return false
	}
	return host == domain || host == "www."+domain || "www."+host == domain || strings.HasSuffix(host, "."+domain)
}

func normalize(host string) string {
	return strings.TrimSuffix(strings.ToLower(host), ".")
}
