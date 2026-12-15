// Command rollup: rollup and retention job for the API metrics (#34).
//
// Every ROLLUP_INTERVAL it calls api_metric_maintain(ROLLUP_LOOKBACK) in the
// stellytics database, which creates the future partitions, rolls up
// api_metric_1m into api_metric_1h and api_metric_1d and drops the expired
// partitions (E5 spec, section 5). All the logic lives in the portal's
// migration 0005; this process only schedules. It exposes GET /healthz, which
// answers 200 while the last successful run is at most two intervals old.
//
// With UMAMI_DATABASE_URL set, the same run also compacts each closed UTC day
// of web events into aggregates in the stellytics database (web.go, #198) and
// deletes the raw events and sessions older than UMAMI_RETENTION_DAYS
// (default 7), never those of a day not yet compacted. Umami 3.4.1 has no
// retention setting of its own; this job does the pruning. It also blanks
// what the sessions store beyond the RFP's metrics: region, city, screen,
// language and, once its day ends, the visitor token (decision 0018). Before
// all that, it erases the visits whose visitor asked for it from the script
// (erase.go, decision 0021).
//
// rollup -check-web compares the aggregates with the raw events still in Umami
// and exits with 1 if any day differs.
//
// rollup -erase-visitor -slug <project> [-yes] erases the visits that contain a
// value read from stdin (erase.go); operator.sh erase-visitor calls it.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type config struct {
	DatabaseURL string
	ListenAddr  string
	Interval    time.Duration
	Lookback    time.Duration
	// Umami database and retention. Without UMAMI_DATABASE_URL the web part is
	// off (the rest of the job carries on as normal).
	UmamiDatabaseURL   string
	UmamiRetentionDays int
}

// Retention of the raw Umami events, in whole UTC days. Value and rationale in
// docs/umami.md and docs/privacy.md (section 6). The minimum covers what the
// portal still reads from them: the last 24 hours and the 24 before.
const (
	defaultUmamiRetentionDays = 7
	minUmamiRetentionDays     = 2
)

func loadConfig(getenv func(string) string) (config, error) {
	c := config{
		DatabaseURL:        getenv("DATABASE_URL"),
		ListenAddr:         getenv("LISTEN_ADDR"),
		Interval:           15 * time.Minute,
		Lookback:           48 * time.Hour,
		UmamiDatabaseURL:   getenv("UMAMI_DATABASE_URL"),
		UmamiRetentionDays: defaultUmamiRetentionDays,
	}
	if c.DatabaseURL == "" {
		return c, errors.New("DATABASE_URL is empty")
	}
	if c.ListenAddr == "" {
		c.ListenAddr = ":8080"
	}
	for name, dst := range map[string]*time.Duration{"ROLLUP_INTERVAL": &c.Interval, "ROLLUP_LOOKBACK": &c.Lookback} {
		if v := getenv(name); v != "" {
			d, err := time.ParseDuration(v)
			if err != nil || d <= 0 {
				return c, fmt.Errorf("invalid %s: %q", name, v)
			}
			*dst = d
		}
	}
	if c.Lookback < 2*time.Hour {
		return c, errors.New("ROLLUP_LOOKBACK must be at least 2h")
	}
	if v := getenv("UMAMI_RETENTION_DAYS"); v != "" {
		d, err := strconv.Atoi(v)
		if err != nil || d < 0 || (d > 0 && d < minUmamiRetentionDays) {
			return c, fmt.Errorf("invalid UMAMI_RETENTION_DAYS: %q (0 or at least %d)", v, minUmamiRetentionDays)
		}
		c.UmamiRetentionDays = d
	}
	if c.UmamiDatabaseURL == "" && getenv("UMAMI_RETENTION_DAYS") != "" {
		return c, errors.New("UMAMI_RETENTION_DAYS without UMAMI_DATABASE_URL has no effect")
	}
	return c, nil
}

func main() {
	healthcheck := flag.Bool("healthcheck", false, "queries the local /healthz and exits (for the container healthcheck)")
	check := flag.Bool("check-web", false, "compares the web aggregates with the raw events still in Umami and exits")
	erase := flag.Bool("erase-visitor", false, "finds the visits of a project that contain a value read from stdin; erases them with -yes")
	slug := flag.String("slug", "", "project of -erase-visitor")
	yes := flag.Bool("yes", false, "makes -erase-visitor erase instead of only showing")
	flag.Parse()

	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	if *healthcheck {
		os.Exit(checkHealth(os.Getenv("LISTEN_ADDR")))
	}
	if *check {
		os.Exit(runCheckWeb(log))
	}
	if *erase {
		os.Exit(runEraseVisitor(*slug, *yes, os.Stdin, os.Stdout))
	}
	if err := run(log); err != nil {
		log.Error("rollup stopped", "err", err)
		os.Exit(1)
	}
}

// maintain runs one run of the job.
func maintain(ctx context.Context, pool *pgxpool.Pool, lookback time.Duration) error {
	_, err := pool.Exec(ctx, "SELECT api_metric_maintain(make_interval(secs => $1))", lookback.Seconds())
	return err
}

// pruneUmami applies the retention of the raw web events (#154, #198): it
// deletes the events created before the cutoff, with their properties, and
// then the sessions of the same age that no longer back any event — a session
// with recent events stays, so that they keep their browser, system and
// location. The Umami 3.4.1 schema has no foreign keys, so the order is only a
// choice; two runs at the same instant are idempotent. It returns the events
// and sessions deleted.
func pruneUmami(ctx context.Context, pool *pgxpool.Pool, before time.Time) (events, sessions int64, err error) {
	for _, table := range []string{"event_data", "revenue"} {
		if _, err := pool.Exec(ctx, "DELETE FROM "+table+" WHERE created_at < $1", before); err != nil {
			return 0, 0, fmt.Errorf("%s: %w", table, err)
		}
	}
	tag, err := pool.Exec(ctx, "DELETE FROM website_event WHERE created_at < $1", before)
	if err != nil {
		return 0, 0, fmt.Errorf("website_event: %w", err)
	}
	events = tag.RowsAffected()
	tag, err = pool.Exec(ctx, `DELETE FROM session s
		WHERE s.created_at < $1
		  AND NOT EXISTS (SELECT 1 FROM website_event e WHERE e.session_id = s.session_id)`, before)
	if err != nil {
		return events, 0, fmt.Errorf("session: %w", err)
	}
	return events, tag.RowsAffected(), nil
}

// trimUmamiSessions blanks what Umami 3.4.1 stores in each session beyond what
// the RFP's metrics need (decision 0018; RFP 3.2 asks for country-level
// geography and device and browser breakdowns):
//
//   - region and city: Umami geolocates the truncated IP down to the city;
//   - screen and language: read by no dashboard (the device class is its own
//     column, filled when the session is created);
//   - distinct_id: the gateway's visitor token of the day. It is kept while its
//     UTC day lasts and blanked afterwards, when it no longer means anything.
//
// Umami only writes these columns when it creates the session (insert ... on
// conflict do nothing) and never reads them back to accept an event, so
// blanking them does not change how later events are grouped. It returns the
// sessions changed; a second run changes nothing.
//
// With keepTokens the tokens of past days stay for now: a visitor's erasure
// request (erase.go) finds its sessions by them, so they must outlive a run in
// which those requests could not be honoured.
func trimUmamiSessions(ctx context.Context, pool *pgxpool.Pool, keepTokens bool) (int64, error) {
	tag, err := pool.Exec(ctx, `UPDATE session SET
			region = NULL, city = NULL, screen = NULL, language = NULL,
			distinct_id = CASE WHEN NOT $1 AND created_at < date_trunc('day', now(), 'UTC') THEN NULL ELSE distinct_id END
		WHERE region IS NOT NULL OR city IS NOT NULL OR screen IS NOT NULL OR language IS NOT NULL
		   OR (NOT $1 AND distinct_id IS NOT NULL AND created_at < date_trunc('day', now(), 'UTC'))`, keepTokens)
	if err != nil {
		return 0, fmt.Errorf("session: %w", err)
	}
	return tag.RowsAffected(), nil
}

func run(log *slog.Logger) error {
	cfg, err := loadConfig(os.Getenv)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pool, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		return fmt.Errorf("DATABASE_URL: %w", err)
	}
	defer pool.Close()

	var umamiPool *pgxpool.Pool
	if cfg.UmamiDatabaseURL != "" {
		umamiPool, err = pgxpool.New(ctx, cfg.UmamiDatabaseURL)
		if err != nil {
			return fmt.Errorf("UMAMI_DATABASE_URL: %w", err)
		}
		defer umamiPool.Close()
		log.Info("web aggregates running", "raw_retention_days", cfg.UmamiRetentionDays)
	} else {
		log.Info("web aggregates and Umami retention off")
	}

	var lastOK atomic.Int64
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if time.Since(time.Unix(0, lastOK.Load())) > 2*cfg.Interval {
			http.Error(w, "no recent run", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	srv := &http.Server{Addr: cfg.ListenAddr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	defer srv.Close()

	log.Info("rollup running", "interval", cfg.Interval.String(), "lookback", cfg.Lookback.String())
	webFailed := false
	for {
		start := time.Now()
		runCtx, cancel := context.WithTimeout(ctx, cfg.Interval)
		err := maintain(runCtx, pool, cfg.Lookback)
		cancel()
		if err != nil {
			log.Error("run failed", "err", err)
		} else if !webFailed {
			// Before the web part, whose first run may take long (backfill).
			lastOK.Store(time.Now().UnixNano())
		}
		if err == nil && umamiPool != nil {
			// A web failure also counts as a failed run, so /healthz turns red if
			// it lasts: meanwhile raw events stay longer than the retention says.
			webCtx, webCancel := context.WithTimeout(ctx, cfg.Interval)
			// Visitors' own erasure requests first: before the day is counted
			// and before the tokens of past days are blanked (erase.go). If
			// they fail, those tokens are kept until a run honours them; the
			// compaction and the retention go on, so the day may be counted
			// with a visit that is erased later.
			requests, sessions, eraseErr := eraseRequested(webCtx, pool, umamiPool)
			if eraseErr != nil {
				eraseErr = fmt.Errorf("visitor erasure requests: %w", eraseErr)
			} else if requests > 0 {
				log.Info("visitor erasure requests processed", "requests", requests, "sessions", sessions)
			}
			if err = errors.Join(eraseErr, maintainWeb(webCtx, log, pool, umamiPool, cfg.UmamiRetentionDays, time.Now())); err != nil {
				log.Error("web run failed", "err", err)
			}
			webFailed = err != nil
			trimmed, trimErr := trimUmamiSessions(webCtx, umamiPool, eraseErr != nil)
			webCancel()
			if trimErr != nil {
				log.Error("Umami session trimming failed", "err", trimErr)
			} else if trimmed > 0 {
				log.Info("Umami sessions trimmed", "sessions", trimmed)
			}
		}
		if err == nil {
			lastOK.Store(time.Now().UnixNano())
			log.Info("run finished", "duration", time.Since(start).String())
		}
		next := time.NewTimer(nextRun(cfg.Interval, err != nil))
		select {
		case <-ctx.Done():
			next.Stop()
			return nil
		case err := <-errc:
			next.Stop()
			return err
		case <-next.C:
		}
	}
}

// runCheckWeb is the -check-web command.
func runCheckWeb(log *slog.Logger) int {
	cfg, err := loadConfig(os.Getenv)
	if err == nil && cfg.UmamiDatabaseURL == "" {
		err = errors.New("UMAMI_DATABASE_URL is empty")
	}
	if err != nil {
		log.Error("web check", "err", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool, err := pgxpool.New(ctx, cfg.DatabaseURL)
	if err != nil {
		log.Error("DATABASE_URL", "err", err)
		return 1
	}
	defer pool.Close()
	umami, err := pgxpool.New(ctx, cfg.UmamiDatabaseURL)
	if err != nil {
		log.Error("UMAMI_DATABASE_URL", "err", err)
		return 1
	}
	defer umami.Close()
	checked, differ, err := checkWeb(ctx, pool, umami)
	if err != nil {
		log.Error("web check", "err", err)
		return 1
	}
	if len(differ) > 0 {
		log.Error("web aggregates differ from the raw events", "checked", checked, "days", differ)
		return 1
	}
	log.Info("web aggregates match the raw events", "days", checked)
	return 0
}

// retryDelay is the wait after a run that failed.
const retryDelay = 30 * time.Second

// nextRun tells how long to wait until the next run. After a failure (the
// database restarting, the migrations not yet applied) it tries again soon,
// instead of spending a whole interval without rolling up and with the
// healthcheck red. The job is idempotent, so repeating has no cost.
func nextRun(interval time.Duration, failed bool) time.Duration {
	if failed && retryDelay < interval {
		return retryDelay
	}
	return interval
}

// checkHealth plays the role of curl/wget in the shell-less image.
func checkHealth(listen string) int {
	if listen == "" {
		listen = ":8080"
	}
	_, port, err := net.SplitHostPort(listen)
	if err != nil {
		return 1
	}
	c := &http.Client{Timeout: 3 * time.Second}
	resp, err := c.Get("http://" + net.JoinHostPort("127.0.0.1", port) + "/healthz")
	if err != nil {
		return 1
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}
