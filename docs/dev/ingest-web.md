# Web gateway (`services/ingest-web`)

Routes, responses and variables are documented in the folder's `README.md`. Anti-bot layers and limits in `docs/anti-bot-and-supply-chain.md`. There is no E3 spec; the contract is here and in the gateway and tracker READMEs.

- `main.go` only builds the configuration and the server; routes in `handler.go`; packages in `internal/` (`config`, `clientip`, `limit`, `site`, `relay`, `proof`, `fingerprint`, `dailykey`, `erase`).
- Routes: `POST /e` (JSON with `Content-Type` `text/plain` or `application/json`, open CORS, no cookies), `POST /x` (a visitor's erasure request, decision 0021), `GET /c` (JS proof challenge), `GET /s/` (files from `SCRIPT_DIR`, one-year immutable cache) and `GET /healthz` (503 when Postgres or Umami does not respond; cached 5 s).
- Order in `POST /e`: rate limit, Global Privacy Control (`Sec-GPC: 1` is dropped with `204`), JS proof, `ingest_site`, fingerprints, relay.

## Layers

- **Opt-in by country (`internal/optin`, decision 0022):** `GET /c?o=1` adds `"o": 1` or `0`. The list of jurisdictions without opt-in must equal the "Yes" rows of `docs/privacy.md`, section 8.2 (tested): change both together. Never return, store or log the country. The database (`GEO_DB`) is copied from the Umami image by the `geo-db` service; without it, everyone is asked.
- **Visitor erasure (`POST /x`, `internal/erase`, decision 0021):** rate limit, JS proof, `ingest_site.domain` against the `Origin` header (`erase.FromSite`), then its own limit per truncated IP. Keep that order: the limit must be spent only by the site's own pages. It queues the day's visitor token (`dailykey.TokenOn`) through the function `visitor_erasure_enqueue`, the only write the `stellytics_ingest` user has. A request with a valid proof gets `204`, queued or dropped (`429` on the limit and `503` on a database failure are the only other answers); never make the answer depend on what exists, and never log the token. `services/rollup` does the erasing.

- **JS execution proof (#25, `internal/proof`):** `GET /c?s=<website>` returns an HMAC-signed token (`PROOF_SECRET`); the script finds a nonce with `PROOF_BITS` leading zero bits in SHA-256 and sends `p:{t,n}` with each event. Without a valid proof: `204` and drop. The proof is never relayed to Umami. In Go tests, `proof.Solve` plays the script's role.
- **`ingest_site` contract** (E2 spec, sections 4 and 6): the gateway connects as `stellytics_ingest` and reads only `ingest_site(umami_website_id, accepts_ingest, domain)`, created by `apps/portal/drizzle/0002_ingest_views.sql` (`domain` since `0014_visitor_erasure.sql`). Its only write is the function `visitor_erasure_enqueue`. A refused site gets the same response as success (`204`) and the event is dropped; cache of at most 1 minute.
- **Fingerprints per IP (#26, `internal/fingerprint`):** hash of UA, `Accept-Language`, language and screen, in memory only. Per truncated IP and site (separate per site so one tenant cannot exhaust others' quota), accepts up to `FINGERPRINT_LIMIT` distinct fingerprints in a sliding window (`FINGERPRINT_WINDOW`); new ones beyond that get `204` and are dropped.

## Relay to Umami

- The payload relayed to `UMAMI_URL/api/send` is rebuilt with only `website`, `hostname`, `url`, `referrer`, `language` and `screen` (plus `name` and `data` of a custom event). `title` is accepted from the script and dropped. Never relay the client's `ip`, `userAgent`, `id` or `timestamp`: Umami would accept them and the client could change IP or session.
- **Visitor token (decision 0018, `internal/dailykey`):** the relay adds its own `id`, an HMAC of site, UTC day, truncated IP and User-Agent keyed with 32 random bytes that live only in memory and change every UTC day. Umami mixes it into the session ID. Never log the key or the token, never derive the key from a secret or the date, and never persist it: the point is that a past session ID cannot be recomputed.
- Umami only receives `Content-Type`, the original `User-Agent` and the **already truncated** IP (`clientip.Truncate`) in the `CLIENT_IP_HEADER` header. `X-Forwarded-For` is only trusted from `TRUSTED_PROXIES`.
- **Stale cache (#52, PR #127):** `SITE_STALE_TTL` (default `0`, max 1 h) in `internal/site`: with the database down, serves the last answer for an ACCEPTED site for up to that time (2 s circuit breaker); never seen, unknown or refused sites return 503 after the TTL. A tenant removed during the outage keeps accepting events for up to `SITE_CACHE_TTL` + `SITE_STALE_TTL`. Passed in `prod.yaml`, off by default.
- **Relay limit (PR #130, ADR 0011):** `RELAY_MAX_INFLIGHT` (default `0`, off) and `RELAY_QUEUE_WAIT` (default 250 ms) in `internal/relay/limited.go`: with no slot in time, `POST /e` answers `503` with `Retry-After`, the event is lost and the just-admitted fingerprint returns to the quota. The `503` only happens for an accepted site within quota, which reveals site status and quota under saturation: **maintainer decision pending** (ADR 0011), so do not enable it in production yet. Passed in `prod.yaml`, off by default.

## Privacy (#24)

- No log carries IP, `X-Forwarded-For` or `User-Agent`; no response sets a cookie.
- The e2e `services/ingest-web/e2e/privacy_test.go` scans the text columns of the `umami` and `stellytics` databases for the full IP and checks that geolocation uses the truncated IP. It requires the gateway to trust the test's `X-Forwarded-For` (`INGEST_TRUSTED_PROXIES`, set in the CI `compose` job).

## Image

`scratch` (no shell); the healthcheck is `ingest-web -healthcheck`. It copies `packages/tracker/published` to `/scripts` when the folder exists.
