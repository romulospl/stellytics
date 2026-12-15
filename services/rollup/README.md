# rollup

Rollup and retention job for the API metrics (#34, E5 spec, section 5). All the logic lives in SQL functions of the migration `apps/portal/drizzle/0005_api_metric_rollup.sql`; this process only schedules the call. With `UMAMI_DATABASE_URL` set, the same run compacts each closed day of web events into aggregates (`web.go`, #198), applies the retention of the raw events in the `umami` database and trims its sessions to browser, system, device class and country (region, city, screen, language and past visitor tokens are blanked) ([`docs/umami.md`](../../docs/umami.md)).

Every `ROLLUP_INTERVAL` it runs, as `stellytics` (owner of the tables), `api_metric_maintain(ROLLUP_LOOKBACK)`, which:

1. creates the monthly partitions for the current month and the next two (`api_metric_ensure_partitions(2)`);
2. rolls up the closed hours (ended at least 5 minutes ago) of `api_metric_1m` into `api_metric_1h`, and the days of those hours into `api_metric_1d` (`api_metric_rollup`), replacing the values with the recomputed sum (idempotent);
3. drops the expired partitions of `api_metric_1m` (`api_metric_drop_partitions`), 35 days after the end of the month. `api_metric_1h`, `api_metric_1d` and the web aggregates do not expire.

| Variable | Default | Use |
|---|---|---|
| `DATABASE_URL` | (required) | `stellytics` database, as the `stellytics` user |
| `ROLLUP_INTERVAL` | `15m` | Interval between runs (the first one runs at startup) |
| `ROLLUP_LOOKBACK` | `48h` | How far back to roll up again on each run (minimum `2h`); covers late batches and the job being stopped for up to that long |
| `UMAMI_DATABASE_URL` | (none) | `umami` database, as the owner of its tables; turns the web part on |
| `UMAMI_RETENTION_DAYS` | `7` | Days of raw web events kept (minimum `2`; `0` keeps them all) |
| `LISTEN_ADDR` | `:8080` | `GET /healthz`: 200 if the last successful run is at most two intervals old |

`rollup -check-web` compares the web aggregates with the raw events still in Umami, changes nothing and exits with 1 if a day differs.

`scratch` image; the healthcheck is `rollup -healthcheck`. If it stays stopped longer than `ROLLUP_LOOKBACK`, roll up again by hand: `SELECT api_metric_rollup(now() - interval '7 days');`.
