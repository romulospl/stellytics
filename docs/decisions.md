# Architecture decisions

The architecture decisions of stellytics (formerly ADRs), one short section each: what was decided and why. Numbers are stable, so code and docs can cite them ("decision 0003"). The full original records, with alternatives and discussion, are in the git history of `docs/adr/` (removed after commit 65030b0).

| No. | Decision | Status |
|---|---|---|
| [0001](#0001-base-tool) | Umami as the base tool | In force |
| [0002](#0002-architecture-and-stack) | Architecture and stack | In force; infrastructure tooling replaced by 0016 |
| [0003](#0003-portal-isolation) | The portal owns tenant isolation | In force |
| [0004](#0004-hosting-and-backup) | Hosting and backup | Replaced by 0016; WAL-G backup kept |
| [0005](#0005-external-monitoring) | External monitoring | In force |
| [0006](#0006-scf-read-api) | SCF read API | In force |
| [0007](#0007-sign-up-with-approval) | Sign-up with approval | In force in the code; no sign-up screen since #186 |
| [0008](#0008-custom-events-and-wallets-kit) | Custom events and Wallets Kit | In force |
| [0009](#0009-high-availability) | High availability | Rejected by 0016 |
| [0010](#0010-wallets-kit-opt-in-adapter) | Wallets Kit opt-in adapter | In force |
| [0011](#0011-umami-relay-limit) | Umami relay limit | In force, off by default |
| [0012](#0012-api-ingestion-through-caddy) | API ingestion through Caddy | In force |
| [0013](#0013-nginx-on-the-host) | Nginx on the host | Replaced by 0014 |
| [0014](#0014-infra-in-docker-compose) | Infrastructure in Docker Compose | In force |
| [0015](#0015-optional-rfp-features) | Optional RFP features | In force |
| [0016](#0016-production-on-a-vps) | Production on one VPS | In force |
| [0017](#0017-operator-invites) | Operator invites | In force in the code; disabled since #186 |
| [0018](#0018-daily-random-key-for-the-umami-session-id) | Daily random key for the Umami session ID | In force |
| [0019](#0019-web-aggregates) | Long-term web aggregates, short raw retention | In force; aggregates no longer expire |
| [0020](#0020-visitor-choice-in-the-script) | Visitor's choice in the script | In force |
| [0021](#0021-erasure-asked-by-the-visitor-from-the-script) | Erasure asked by the visitor, from the script | In force |
| [0022](#0022-consent-asked-by-country) | Consent asked by country | In force |

## 0001. Base tool

- Web analytics run on **Umami**, pinned to **v3.4.1**, used headless (ingestion, storage, statistics API) with no fork. Upgrades only by PR, with a release at least two weeks old ([`umami.md`](umami.md)).
- **Why:** MIT license (GoatCounter's EUPL is modified), PostgreSQL only (the RFP needs Postgres for API metrics), an active team of maintainers for the handover, and the RFP's minimum metrics out of the box.
- Umami has no open sign-up, no comparative view and no API metrics; those live in the portal. Session recording and heatmaps stay off, with a test.

## 0002. Architecture and stack

- **TypeScript** for the portal (Next.js) and the browser script; **Go** only for ingestion in `services/`: the web gateway and an OpenTelemetry Collector built with OCB plus its own components.
- One PostgreSQL cluster with two databases: `umami` (Umami's) and `stellytics` (tenants, keys, API metrics).
- API metrics: counters and fixed-bucket histograms per tenant, service, route and status, partitioned by month, rolled up from 1 minute to 1 hour and 1 day. **No TimescaleDB:** its compression and continuous aggregates are under a non-OSI license.
- Privacy by architecture: the gateway truncates the IP before Umami sees it; no cookies and no identifier in the browser.
- **Why:** the OTel Collector already solves OTLP; one language per side keeps the monorepo easy to hand over.

## 0003. Portal isolation

- The **portal alone** enforces isolation between tenants, for web data (read from Umami) and API data (read from Postgres).
- The tenant always comes from the session, never from a client value. All data access goes through `src/lib/data/` and `src/lib/umami/` with a context from `src/lib/access.ts`; a lint rule enforces it, and the isolation suite runs in CI.
- The portal creates only sites in Umami, owned by one service account. Umami is never reachable from outside.
- **Why:** tenants never talk to Umami, so Umami's own access control is never exercised; isolation needs one owner.

## 0004. Hosting and backup

Replaced by [0016](#0016-production-on-a-vps). What remains: **continuous WAL-G backup** of Postgres, encrypted on the client (libsodium, key kept off the server), with a daily base backup and point-in-time restore tested in CI. Optional since the public demo: with `WALG_S3_*` empty, `deploy.sh` runs the stack without backup and warns.

## 0005. External monitoring

- **Prometheus, blackbox exporter and Alertmanager** on a second, small host, separate from production, so the monitor does not go down with it.
- Probes every 15 seconds over HTTPS: portal (`/api/health`), web gateway (`/healthz`) and API ingestion.
- E-mail alerts: endpoint down for 1 minute, certificate expiring in under 14 days, probe failing, prober down. An optional always-firing `Watchdog` goes to an external heartbeat service, to catch the monitor itself going down.
- Rules and alerts are tested in CI (`monitoring` job).

## 0006. SCF read API

- `GET /api/v1/projects`, `/api/v1/web` and `/api/v1/api` in the portal, authenticated by an operator read key `nrk_<prefix>_<secret>`. Only the prefix and SHA-256 are stored.
- One scope: the global metrics of active projects, the same as the operator dashboards. A key works while its creator is an operator; at most 20 active keys.
- `/web` and `/api` filter by `project=<slug>`, and the three endpoints paginate by slug with `limit` (default 100, maximum 500) and an opaque `cursor` (#199). A slug that is not an active project gets `400`, whether or not it exists.
- Limits in memory: 300 requests per minute per key (`READ_API_LIMIT`; 60 before #199), and twice that in key lookups per minute per truncated IP, so one client can use its whole key. Every rejection is the same `401`. No CORS: server to server only.
- **Why:** the SCF feeds spreadsheets and reports without access to Umami or the database, through the same isolated data layer.

## 0007. Sign-up with approval

- With `SIGNUP_APPROVAL=true`, a new project starts `pending`, sees only a waiting page and cannot ingest until an operator approves it. Rejecting means removing, with a reason. Every step goes to `audit_log`.
- Off by default. Since #186 the portal has no sign-up screen; the logic remains in the code.

## 0008. Custom events and Wallets Kit

- The script exposes `window.stellytics.event(name, properties?)`. The script validates, and the gateway validates again: name of 1 to 50 characters, up to 10 properties, limited sizes and types.
- Automatic Wallets Kit capture is **not possible**: the kit reports only through callbacks in the tenant's own module, which a separate script cannot reach without monkey patching.
- Hard privacy rule: no wallet address, public key, transaction hash or amount, ever.

## 0009. High availability

Rejected by [0016](#0016-production-on-a-vps). The 99.99% (ingestion) and 99.9% (dashboards) figures are reported as RFP targets, not as commitments ([`sla.md`](sla.md)).

## 0010. Wallets Kit opt-in adapter

- Script v1.3.0 added `window.stellytics.wallets(kit, KitEventType)`: one call from the tenant, not automatic capture.
- It subscribes only to `WALLET_SELECTED` (sends `wallet_selected` with the wallet's module ID, at most 32 characters) and `DISCONNECT` (sends `wallet_disconnected`). Never `STATE_UPDATED`, which carries the address.
- Idempotent per kit, never throws, no storage.

## 0011. Umami relay limit

- `RELAY_MAX_INFLIGHT` caps simultaneous relays from the gateway to Umami; `RELAY_QUEUE_WAIT` (default 250 ms) is how long a request waits for a slot. **Default `0`: off**, behaviour unchanged.
- When saturated, the gateway answers `204` and drops the event, like other drops, so the status reveals nothing. Dropped events are counted and logged once a minute, without IP, User-Agent or site.
- Only the relay is limited; a saturation drop does not spend the IP's fingerprint quota.
- Pending maintainer decision: do not enable it in production yet.

## 0012. API ingestion through Caddy

- The collector and the rollup job run in `infra/compose/prod.yaml` with no published port. OTLP reaches them through Caddy on its own host (`API_HOST`), port 443: HTTP on `/v1/*`, gRPC by content type; everything else is `404`.
- The collector has a memory ceiling (`COLLECTOR_MEM_LIMIT`, 512 MB by default).
- Open: no per-IP or per-key request limit at the proxy or the collector.

## 0013. Nginx on the host

Replaced by [0014](#0014-infra-in-docker-compose). Nginx with Certbot on the host was tried for one day and dropped in favour of Caddy in Compose.

## 0014. Infra in Docker Compose

- Every service, the public proxy included, runs in Docker Compose. **Caddy** is the only container with public ports (80 and 443), gets TLS certificates automatically and routes to the portal, gateway and collector.
- Postgres is published only on the server's loopback, for administration through an SSH tunnel. Umami is never published.
- Caddy writes no access log and filters request fields out of its error logs.

## 0015. Optional RFP features

- **Custom events:** adopted; the site dashboard shows the 10 most frequent.
- **Wallets:** adopted through the one-line opt-in adapter. "No tenant configuration" is not met, and the proposal must say so.
- Script **v1.5.0** ignores the wallet the kit remembers, so only real choices count. Older versions stay published, unchanged.
- The SCF view and the read API do not show events or wallets yet.

## 0016. Production on a VPS

- Production is **one VPS with Docker Compose**: `init.sh` prepares the host and `.env.production`, `deploy.sh` builds and starts `infra/compose/prod.yaml` and installs the backup timer.
- WAL-G backup to any S3-compatible bucket. The operator chooses and declares the provider and region (data residency). The bucket is optional (the demo runs without one); without it a server failure loses the data.
- OpenTofu, Ansible and all high-availability pieces are removed. External monitoring stays on its own host (`infra/monitoring/configure.sh`).
- **Why:** a setup another team can rebuild from the repository alone. A server failure means downtime until a restore from backup ([`deploy.md`](deploy.md)).

## 0017. Operator invites

- `operator.mjs invite` e-mails a single-use link, valid for 3 days; only the token's SHA-256 is stored, and the row is deleted once used. Only people with SSH and sudo on the server can run it. Every step goes to `audit_log`.
- Since #186 the portal has no `/invite` page, so the command is disabled; use `operator.mjs create`.

## 0018. Daily random key for the Umami session ID

- The gateway fills the `id` field of every event it relays with a **visitor token**: an HMAC of the site, the UTC day, the truncated IP and the User-Agent, keyed with 32 random bytes that exist only in the gateway's memory and are replaced at each UTC midnight, with or without traffic (`services/ingest-web/internal/dailykey`). Umami 3.4.1, still unpatched, mixes that field into its session ID. An `id` sent by the client is still dropped.
- Umami runs with `SALT_ROTATION=day`, as a second layer: without the token, sessions would still be split per UTC day. Its salt is the hash of a date, so it does not make the ID unrecoverable by itself.
- The rollup job trims Umami's `session` table to what the metrics need: it blanks `region`, `city`, `screen` and `language` on every run and the visitor token (`distinct_id`) once its day ends; browser, operating system, device class and country stay. The one exception: while a visitor's erasure request could not be honoured, the tokens of past days are kept until a run honours it ([decision 0021](#0021-erasure-asked-by-the-visitor-from-the-script)).
- The gateway does not relay the page `title` to Umami: no RFP metric uses it, and it may carry personal data the tenant's page put there.
- **Why:** Umami derives the session ID from the site, the truncated IP, the User-Agent, a salt computed from the date and `APP_SECRET`. Nothing in it is random, so whoever holds the secret could recompute a visitor's ID months later; that makes the stored events personal data that nobody can reliably match to a person asking for erasure. With the daily key gone, a past ID cannot be recomputed by anyone. RFP 3.2 asks to minimize the set of users who can exercise the right to erasure and accepts limits on unique-visitor tracking across sessions; it asks for geography at country level only.
- **Consequences:** unique visitors are counted per UTC day (a person who returns on five days counts five times in a longer period); a visit that crosses UTC midnight becomes two sessions; a gateway restart draws a new key, so that day's visitors may count twice; the key is per process, so more than one gateway instance would need a shared key. Individual events are still stored for the retention period, grouped by an ID that is valid for one day; they are treated as personal data while they exist ([`privacy.md`](privacy.md), section 7). A visitor can be found only by a value the site itself sent; `operator.sh erase-visitor` erases the visits that contain it.
- **Data stored before this decision** keeps the old, recomputable IDs until retention removes it. Changing `UMAMI_APP_SECRET` once at the cut-over, and destroying the old value, makes those IDs unrecoverable at once ([`runbooks/secret-rotation.md`](runbooks/secret-rotation.md)).

## 0019. Web aggregates

- `services/rollup` turns each closed UTC day of Umami's events into counts in the `stellytics` database: totals per site and day, page views and visitors per site and hour, and referrer, country, device, browser, custom event and wallet per site and day. No visitor or session ID, IP, User-Agent or URL.
- Aggregates **do not expire**: web counts and the hourly and daily API metrics stay until the project is erased (until 15 December 2026 both expired after 25 months). Raw events are kept for **7 days** (before: 183), and never deleted before their day is compacted.
- The portal reads closed days from the aggregates and the current day, and the 24-hour view, from Umami.
- The job reads the `umami` database with SQL instead of calling the API: one snapshot for all sites, no 100- or 500-row limits and no API key in the job. The cost is depending on the 3.4.1 schema, which the pruning already did; a CI test compares the result with the API.
- **Why:** RFP 3.2 asks for the metrics "for selectable time ranges" and to minimize who can exercise the right to erasure. Statistics should outlive the events, and the events are the part that may be personal data. RFP 3.3 asks for at least 24 months of API aggregates, "preferably longer", and the SCF panel asked for web aggregates to stay unless a tenant or operator deletes them.
- **Consequences:** it relies on decision 0018 (visitors of different days can be added up). The comparison with the previous period estimates that period's first, partial day. Statistics the aggregates do not hold (for example, pages) cannot be computed later for days past the raw retention. Values seen once, such as a rare referrer, stay as a count of 1; the aggregates are treated as anonymous, with that limit ([`privacy.md`](privacy.md), section 7). The aggregate tables only grow; the operator sees it in the disk alerts.
- **Reading them:** the dashboards and the read API have the periods `24m` and `all` besides the ones up to 12 months. `all` starts at the month of the first data and has no comparison, since nothing comes before it.

## 0020. Visitor choice in the script

- Script v1.7.0 has an opt-out (`window.stellytics.optOut()`), its reverse (`optIn()`) and `allowed()`. With `data-consent` on the tag, nothing is sent before `optIn()` (with the value `auto`, only where the visitor's country needs it: [decision 0022](#0022-consent-asked-by-country)). A browser with Global Privacy Control on is never measured: the script sends nothing, and the gateway drops any event with the `Sec-GPC: 1` header, which covers the versions before v1.7.0.
- The choice is stored in `localStorage` as `in` or `out`, and only after the visitor makes it. This is the one exception to "no browser storage"; an identifier is never stored.
- From v1.7.0 the script sends no query string (`utm_*` included), only the referrer's site and no browser language.
- **Why:** RFP 3.2 asks for compliance without opt-in and for the list of countries where that is not possible. France, the United Kingdom and Switzerland accept audience measurement without opt-in only if the visitor can refuse; the French criteria also rule out `utm_*` and the referrer's path, and the Spanish list of allowed measures does not include the language ([`privacy.md`](privacy.md), section 8). No metric of the RFP uses what was removed.
- **Alternative rejected:** leaving the storage of the choice to each site. It keeps the script free of storage, but every project would have to build it.
- **Consequences:** visitors who refuse, or whose browser sends Global Privacy Control, are missing from the numbers. The choice is per origin and per browser, and is lost when the visitor clears the site's data. Versions before v1.7.0 stay as published: a site on them has Global Privacy Control through the gateway, but no opt-out. Since v1.8.0 refusing also erases the day's visits ([decision 0021](#0021-erasure-asked-by-the-visitor-from-the-script)).

## 0021. Erasure asked by the visitor, from the script

- Since script v1.8.0, `optOut()` also asks the gateway to erase what that browser sent **on the current UTC day** (`POST /x`). The request carries the site ID and the JS proof, and nothing about the visitor.
- A browser that was not being counted (already refused, consent never given, or Global Privacy Control on) sends nothing.
- The gateway computes the visitor token of the day from the site, the truncated IP and the User-Agent of the request, the same way it does for an event (decision 0018), and queues it in `visitor_erasure_request`. Umami keeps that token in `session.distinct_id` until the day ends, so the rollup job finds the sessions by it and deletes them, with their events, on its next run (15 minutes by default).
- Nothing is stored in the browser for this, and the daily key is still destroyed at midnight. Visits of earlier days cannot be found this way; they leave with the 7-day retention, or with `operator.sh erase-visitor` when the visitor can give a value that appears in them.
- **Why:** RFP 3.2 (right to erasure). Without it, a visitor with nothing that identifies them in the data could not have anything erased. An objection is also a ground for erasure ([GDPR article 17(1)(c)](https://gdpr-info.eu/art-17-gdpr/)), so refusing and erasing are one action. The request proves nothing about who asks; it does not need to, because it can only reach the sessions that the same network and browser produce.
- **Alternatives rejected:** keeping the daily keys for 7 days to reach earlier days (it weakens decision 0018, and every gateway restart loses the keys anyway, so the reach could not be promised); an identifier or a receipt in the browser (it breaks decision 0020 and would itself need consent).

**Risks considered, and what answers each:**

| Risk | Control | Test |
|---|---|---|
| Another site makes the visitor's browser ask (CSRF), or spends the visitor's limit | The gateway takes the request only when `Origin` is the site's registered domain, the same name with or without `www.`, or a subdomain of the registered domain (`ingest_site.domain`). The check comes before the limit | `TestEraseDropsWithTheSameAnswer`, `TestFromSite`; the order in `TestEraseLimitedPerIP` |
| The answer tells whether someone visited | A request with a valid proof gets the same `204` whether it was queued or dropped; the gateway only queues, and nothing is erased while it answers. The other answers, `429` (the limit) and `503` (the database), do not depend on anyone's visits. The route's own `429` tells only that the site ID and that domain are registered together, which the site's pages already show | `TestEraseDropsWithTheSameAnswer` |
| A flood of requests | The general limit per truncated IP and the JS proof for every request, which is all that bounds the one lookup of the site's domain; then, for the site's own pages, a limit of its own (5 at once, then one a minute), a queue with no duplicates capped at 10,000 rows, and one search per run for the whole queue | `TestEraseLimitedPerIP`, `tenant-model.test.ts` |
| The gateway gains a way to write to the database | It may only execute `visitor_erasure_enqueue`; it cannot read, change or empty the queue. Its lack of access to the `umami` database is older than this decision (`infra/compose/postgres/init/01-databases.sh`) | `tenant-model.test.ts` |
| The request or the logs become a record of the visitor | The queue holds site, token and day, and is emptied on every run; the token, the IP and the User-Agent are never logged; `audit_log` gets one `visitor.erased` row per site and run, with counts | `TestEraseDatabaseFailureLogsNoVisitor`, `TestEraseRequested` |
| One project's request erases another's visits | The token mixes the site in, and the job matches site and token | `TestInputsSeparateTokens` (`dailykey`), `TestEraseRequested` |

**Accepted limits:**

- Someone on the same network who sends another browser's exact User-Agent can erase that browser's visits of the day. They gain nothing but a lower count for the open day; closed days are already counts and do not change. People who share a network and a browser version are one session already, and are erased together.
- A visitor who changed network or updated the browser since the visit is not found. The same goes for a browser that reached the gateway over IPv4 for the visit and over IPv6 for the request, or the reverse.
- **A gateway restart draws a new key** (decision 0018), so the visits made before it are out of reach, even on the same day; so are the visits a second gateway instance received. The reach is "since the gateway last started, today", and every deploy that rebuilds the gateway restarts it.
- The limit is per truncated IP, for all sites together: a sixth request within a minute from the same network gets `429`. The script does not try again, because the refusal is already stored. For the same reason, a refusal made before the page's proof is ready and followed by a page change, or when the challenge fails, sends no request at all.
- Refusing and accepting again before the job runs erases the visits made in between as well.
- The script asks only if the browser is being counted at the moment of the refusal. A visitor who was counted earlier today and then lost the stored choice (site data cleared, storage blocked) on a site that asks for consent, or who turned Global Privacy Control on before refusing, sends no request.
- A request made just before midnight UTC, while a run of the job is in progress across midnight, finds nothing: that run blanks the day's tokens after it has already read the queue. A run takes seconds, or minutes when it has days to compact after a restart. While the job cannot erase, it keeps the tokens of past days, so the requests wait; but the day may by then be counted with those visits. A job that was not running at all loses nothing: its first run erases before it blanks any token. The script gets no confirmation either way.
- The two databases do not commit together: if recording fails right after the sessions are erased, the erasure has no `visitor.erased` row.
- The queue is emptied by the rollup job with its web part on (`UMAMI_DATABASE_URL`, set in both Compose files). Without it, requests would stay queued, up to the cap.
- After a point-in-time restore, erasures made after the target come back and cannot be repeated; the retention removes those events within 7 days.

## 0022. Consent asked by country

- Since script v1.9.0, `data-consent="auto"` on the tag makes stellytics apply the table in [`privacy.md`](privacy.md), section 8.2, by itself: it waits for `optIn()` only where the visitor's country needs consent. `needsConsent()` tells the site's banner whether to appear.
- The gateway finds the country from the truncated IP, in memory, when the script asks for its challenge (`GET /c` with `o=1`), and answers only `1` (opt-in needed) or `0`. The country is not sent, stored or logged.
- **Only the jurisdictions with "Yes" in the table skip the question** (`services/ingest-web/internal/optin`; a test compares the code with the document). Everything else needs consent: the countries with "No", the ones nobody checked (the other US states among them), an IP with no country, an older gateway and a gateway that does not answer.
- The country database is the GeoLite2 City file that ships in the Umami image, the one behind the country statistics. A one-shot Compose service (`geo-db`) copies it to a volume the gateway reads. It is not put in the gateway's image, which this repository publishes, because it has a license of its own.
- **Why:** RFP 3.2 asks for compliance without opt-in and for the jurisdictions where that is not possible. With one setting per tag, a site had to find the visitor's country by itself to ask only where needed, or ask everyone.
- **Alternatives rejected:** asking the Umami API (it only geolocates an event it stores); a separate route (the script already makes the challenge request on every page); sending the country to the page (the site does not need it).
- **Consequences:** with `auto`, a visitor who has not chosen causes one request before any consent, with the site ID and nothing read from the device, to learn whether consent is needed. The answer is as good as the database: a VPN or a wrong entry gives another country's rule. A page whose challenge fails asks for consent and counts nothing.

## Adding a decision

Add a numbered section at the end and a row to the table. When a decision changes, update its section and status instead of adding a parallel one, and say in the commit which decision changed and why.
