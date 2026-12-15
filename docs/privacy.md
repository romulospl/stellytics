# Privacy and GDPR

This document describes what the platform does with personal data, from reading the code on `main`, and lists what does not exist yet. It is **not legal advice**. It states the project's position on visitors' rights (section 7) and on where opt-in is needed (section 8), with sources; the roles (controller and processor, section 2) are a proposal. What was not checked is marked as such. It addresses issue [#40](https://github.com/romulospl/stellytics/issues/40).

Conventions: "verified" means the statement was checked against the code or configuration cited next to it. "Not verified" means it depends on third-party behaviour (Umami, the SMTP provider, the VPS and S3 storage providers) or on something the repository does not have yet.

Sections verified directly in the code: 3.1 (`tracker.ts`, `relay.go`), 3.3 (`auth.ts`, `schema.ts`) and 4 (`clientip.go`). The others combine code, specs and ADRs, as stated in each one.

> **Current state of the portal (since #186):** it is public and read-only, with no sign-up, no sign-in and no account or operator pages. Wherever this document describes accounts, sessions or erasure, it says what the code holds and what can actually be run in this version.

## 1. Summary

- **Visitors, in short:** visitor events are pseudonymised at collection: the session ID depends on a random key that exists only in the gateway's memory and is replaced at the end of each UTC day. After that day nobody, including the operator, can link stored events to a person. Raw events are deleted after 7 days; only counts remain.
- **Visitors of tenant sites (web analytics):** no cookie and no identifier in the browser. Since script v1.7.0 the visitor can refuse, and the script stores that choice, and nothing else, in `localStorage` ([decision 0020](decisions.md#0020-visitor-choice-in-the-script)). Since v1.8.0 refusing also erases that browser's visits of the day ([decision 0021](decisions.md#0021-erasure-asked-by-the-visitor-from-the-script)). The full IP is never stored: the gateway truncates it before relaying to Umami. Since [decision 0018](decisions.md#0018-daily-random-key-for-the-umami-session-id) the session ID that groups a visitor's events is valid for one UTC day and cannot be recomputed afterwards, so "unique visitors" are counted per day.
- **Visitors of the portal itself:** the public home page (`/`) loads the same tracking script, with the same handling as tenant sites, when the public demo uses a real project (`DEMO_TENANT_SLUG`). That project's numbers are public at `/demo`, `/operator` and its public card (`/p/<slug>`); they are aggregates, with no per-visitor data.
- **Tenant API calls (API analytics):** only counters and histograms per route, method and status, every minute. Traces, spans and logs are dropped.
- **Portal users (email, name, hashed password):** these are personal data and live in the `stellytics` database. In this version nobody can sign up or sign in through the portal; accounts exist only when the admin command creates them (section 3.3). The session layer does not store the IP.
- **Where they would live:** in the region of the VPS and of the S3 backup bucket that the operator chooses; the proof of concept runs in **Brazil** and production moves to an **EU region** in Tranche 1.
- **Erasure:** the visitor erases their own visits of the day by refusing (script v1.8.0, section 7.3). Whoever operates the server has two commands: `operator.sh erase-project` erases a project, and optionally its owner's account (#154), and `operator.sh erase-visitor` erases the visits that contain a value the visitor gives. Besides them, automatic retention deletes individual web events older than 7 days, keeping only daily and hourly counts (section 6). Section 7 explains when a visitor can be found, and how a request is answered. The screens for deleting one's own account and for the operator to erase a project were removed with the signed-in pages (#186); their code remains.

## 2. Roles (proposal to validate)

| Data | Who decides purpose and means (proposed) | Platform's role (proposed) |
|---|---|---|
| Visitor events from the tenant's sites and the tenant's API metrics | The project (tenant), which installs the script or OpenTelemetry | **Processor** |
| Portal account (email, name, password, sessions) | The platform itself | **Controller** |
| `audit_log` and operation records (project removal, keys) | The platform | **Controller** |

Consequences to handle with legal counsel, **not resolved here**: who is the legal entity that operates the instance (the repository is open source; whoever hosts it takes on the role), a data processing agreement (DPA) with each tenant, the text of the portal's privacy notice and guidance to tenants on the notice they must give their own visitors. SCF operators see data from every project (section 5); the relationship between the SCF and each tenant also needs to be defined.

## 3. What is collected and where it lives

### 3.1 Web analytics

The `packages/tracker` script sends one page view per load (and per route change in an SPA) with these fields (`packages/tracker/src/tracker.ts`): `website` (site ID), `hostname`, `url` (path only; the query string is discarded, `utm_*` included), `referrer` (scheme and host of the site the visitor came from, never the page), `title` and `screen` (width x height). Versions before v1.7.0, which stay as published, also send the `utm_*` parameters, the referrer's path and `language` (`navigator.language`); this document describes v1.7.0. The JS execution proof goes along with it, and the gateway does not relay it. A custom event (`window.stellytics.event`) carries the same fields plus its `name` and `data` (up to 10 properties of limited size). The opt-in Wallets Kit adapter (`window.stellytics.wallets`) sends two such events: `wallet_selected`, with the wallet module's ID (for example `freighter`; never an address), and `wallet_disconnected`.

The gateway (`services/ingest-web/internal/relay/relay.go`) rebuilds the payload with only these fields (and the `name` and `data` of a custom event, which Umami stores in `website_event` and `event_data`) and relays it to Umami with the original `User-Agent` and the **already truncated** IP in a header. It never relays `ip`, `userAgent`, `id` or `timestamp` sent by the client. Since decision 0018 it does not relay `title` either: the script still sends it, and the gateway drops it (`TestSendDropsTitle`), so no page title is stored.

Umami (v3.4.1, unpatched, `docs/umami.md`) stores the events in the `umami` database. Checked in the v3.4.1 source code (14 December 2026): `src/lib/detect.ts` geolocates the truncated IP with the bundled **GeoLite2-City** database (MaxMind, through the `maxmind` package; the image build downloads it in `scripts/build-geo.js`), and `src/app/api/send/route.ts` passes the result to `createSession`, which writes **country, region and city** to the `session` table (`country` char(2), `region` varchar(20), `city` varchar(50), each indexed per site and date; `prisma/schema.prisma`, model `Session`). The same row holds `browser`, `os`, `device`, `screen` and `language`, all tied to the `session_id`. The `website_event` table has no geolocation columns. So each stored session carried a city-level location derived from the truncated IP, more than the country the RFP asks for (section 3.2 of the RFP). Since decision 0018 the rollup job blanks `region`, `city`, `screen` and `language` on every run, and the visitor token in `distinct_id` once its UTC day has ended (`trimUmamiSessions` in `services/rollup/main.go`); a session holds the first four for at most one rollup interval (15 minutes by default). What stays per session is the browser, the operating system, the device class and the country. It was also verified that the session's country comes from the truncated IP and that the full IP does not appear in any text column of the `umami` and `stellytics` databases (`services/ingest-web/e2e/privacy_test.go`, runs in the CI `compose` job). Not verified against a live database: only the source code was read.

Point of attention: `url` is data that the tenant's page defines. A path such as `/profile/maria@example.com` would be stored. The script already discards the query string, and the gateway drops the page title, but the tenant should avoid personal data in paths. The names and properties of custom events are the tenant's too.

### 3.2 API analytics

The collector (`services/collector`) authenticates by the ingest key, stores the key's tenant and ignores whatever the client says about it. The `stellyticspg` exporter turns HTTP server spans and the duration metric into per-minute points in the `api_metric_1m` table: tenant, service, normalized route, method, status, count, sum of durations and histogram (`docs/specs/e5-api-pipeline.md`, section 4). Traces, spans and logs are dropped and are not stored. There is no IP or end-user identifier in the columns.

Point of attention: the route is text. Numeric segments, UUIDs, Stellar addresses and hex hashes become placeholders (`{id}`, `{uuid}`, `{address}`, `{hash}`), but another segment carrying personal data (for example `/users/maria`) would be stored as received, and an `http.route` sent by the client is used as received. Partial mitigation: a cap of 500 routes per service and day, then `{other}`.

### 3.3 Portal accounts

**In this version (#186) the portal has no sign-up, sign-in or account page and serves no authentication route** (`/api` has only `health` and `v1`), so it creates no account, session or cookie. The tables and the Better Auth configuration described below remain in the code and its tests. An account exists only when the admin command creates it (`operator.mjs create`, for an SCF operator).

Tables `user`, `account`, `session` and `verification` (`apps/portal/src/lib/db/schema.ts`):

- `user`: name, email, role and dates. `account`: hashed password (Better Auth). `tenant_member`: the link between the user and the project.
- `session`: token, expiry and **`user_agent`**. `ip_address` is always null, because the `databaseHooks.session.create.before` hook in `apps/portal/src/lib/auth.ts` clears it. That is, the User-Agent of whoever signs in to the portal **is stored**; the IP is not.
- `verification`: email confirmation and password reset tokens.
- `operator_invite` (ADR 0017): the email of the person invited to be an SCF operator and the SHA-256 of the invite token, only while the invite is pending. The row is deleted when the invite is accepted, cancelled or replaced, and the admin script deletes the expired ones.
- `operator_api_key` (SCF read keys, decision 0006): name, public prefix, SHA-256 of the key, the operator who created it and the date of last use. The full key is never stored.
- Better Auth is configured with a session cookie (needed for login), a 7-day session renewed on each day of use. With no sign-in route, no such cookie is set in this version. It would apply only to the portal, not to tenant sites.
- The attempt limit per IP (`rateLimit` in `auth.ts`) is in memory, per instance. Whether Better Auth or Next.js logs the IP at some point **was not verified**.

### 3.4 Audit log and keys

`audit_log` receives the action, who did it (`actor_user_id`), tenant, date and `details` (`tenant.created`, `tenant.removed`, `tenant.reactivated`, `operator.created`, `ingest_key.created`, `ingest_key.revoked`, among others). The code and the schema comment say it carries no key, password or IP. The reason for removing a project is free text typed by the operator and goes to `details` and also to `tenant.status_reason`; `tenant.status_changed_by` stores the operator (foreign key to `user` with `onDelete: set null`), that is, deleting the operator clears that field, but not the `actor_user_id` of the `audit_log`. The table only accepts inserts (triggers in `apps/portal/drizzle/0002_ingest_views.sql` and `0009_erasure.sql` against UPDATE, DELETE and TRUNCATE) and has no foreign key, on purpose: it survives the deletion of the user or the tenant.

**Single exception (#154):** the trigger in `0009_erasure.sql` accepts one change and only that one — replacing an existing `actor_user_id` with the `[erased]` marker, without touching the other columns. That is what account deletion runs: the person's actions stay in the history, but no longer point to them, whose row has left the database. The isolation test (`apps/portal/test/isolation.test.ts`) checks that any other change, DELETE and TRUNCATE are still refused and that the marker in the code is the same as the trigger's.

The full ingest key is never stored; only the prefix and the SHA-256 (`ingest_key`), and `last_used_on` stores only the date.

### 3.5 Email

**Nothing in this version sends email:** there is no sign-up or password reset page, and the operator invite command is disabled (`operator.mjs`). The code can send through SMTP (`apps/portal/src/lib/mail.ts`, variable `SMTP_URL`, optional) two messages, in plain text: email confirmation and password reset. On failure, the log carries only the error type, without recipient or body. Which SMTP provider will be used in production **is not defined in the repository** (`.env.production.example` leaves `SMTP_URL` empty). The provider will be a sub-processor: it must be in the declared region (section 6) or have transfer safeguards, and this **was not verified**. There is no marketing email.

### 3.6 Logs and memory

- **Gateway:** no log carries IP, `X-Forwarded-For` or `User-Agent`; a panic is logged with `path` and `fmt.Sprint(v)` (`handler.go`, `recoverPanic`), where `v` is an arbitrary panic value: it carries no IP by design, but the content is not controlled. The log level is the `slog` default (Info), so the `Debug` "event dropped" logs are off. No response sets a cookie. The request limit per IP and the fingerprint count (hash of User-Agent, `Accept-Language`, language and screen) use the **truncated** IP, only in memory and for a short window (`internal/limit`, `internal/fingerprint`).
- **Caddy:** does not configure an access log; error logs go to the container's stderr with IP, port, headers, URI and TLS data removed by the filter in `infra/caddy/Caddyfile`. Host-wide logs may follow the system's default configuration.
- **Collector:** when the query on `ingest_key_active` fails, the log carries the key prefix (`ingestkeyauth/auth.go`), which is the public part and is not personal data; the full key is not logged. A read of all the collector's logs **was not done**.
- **Portal:** the Better Auth logger is at `warn` (`auth.ts`), and email sending logs only the error type.
- **Containers:** in production they use `json-file` with 20 MB per file and 5 files (`x-logging` in `infra/compose/prod.yaml`). Rotation is by size, not by time, so there is no fixed retention period for the logs. The content of the Umami and Postgres logs **was not verified**.

## 4. IP truncation

`services/ingest-web/internal/clientip/clientip.go`, function `Truncate`: zeroes the last octet of IPv4 (`203.0.113.77` becomes `203.0.113.0`) and everything after the `/48` of IPv6; IPv4 mapped in IPv6 is treated as IPv4. Tested in `clientip_test.go`. The full IP exists only in the request's memory. `X-Forwarded-For` only counts when it comes from `TRUSTED_PROXIES` (Caddy on the Docker network in production). Honest limit: a truncated IPv4 still identifies a network of up to 256 addresses, and the full `User-Agent` still goes to Umami. Whether this set is "personal data" depends on the legal assessment and on what Umami stores (not verified).

## 5. Who has access

- Each tenant sees only its own data; the tenant always comes from the session (ADR 0003, suite `apps/portal/test/isolation.test.ts`).
- The SCF operator has global read access through the read API (`/api/v1/projects`, `/web` and `/api`), authenticated by a read key tied to an operator account (decision 0006): aggregated numbers per project, no events and no per-visitor data. The signed-in operator dashboards were removed (#186); `/operator` is now the public demo, limited to the one demo project. Operators are created only by admin command (the email invite of ADR 0017 is disabled in this version), and each step writes to the `audit_log`.
- The demo project's numbers are public, with no sign-in, at `/demo`, `/operator` and `/p/<slug>`: sample data by default, or the single project named in `DEMO_TENANT_SLUG`. No other project has a public page.
- Umami stays on the internal network only: no published port and no Caddy route (`docs/umami.md`, #62). Session recording and heatmaps are off, and there is a test (`TestRecorderRecordsNothing`).
- Whoever administers the VPS and the database over SSH also has access to everything. There is no documented access control beyond the admin tunnel (`docs/deploy.md`); access process and logging **not verified**.

## 6. Data residency and retention

**Where they live** ([ADR 0016](decisions.md#0016-production-on-a-vps)): in the region of the VPS and of the S3 backup bucket that the operator chooses; the repository fixes neither provider nor region. The proof of concept (`stellytics.xyz`) runs in **Brazil**, without pilots; production moves to an **EU region** in Tranche 1, and that change has not been made yet. The RFP requires declaring the residency: the operator must decide and declare the region (for example, EU) before receiving data. Backups are **optional**: with `WALG_S3_*` empty there is no backup and no copy outside the VPS. When configured, WAL-G backups leave the VPS **encrypted on the client** (`WALG_LIBSODIUM_KEY`, kept outside the VPS). External monitoring (ADR 0005) runs on a separate host, also chosen by the operator, and, according to the ADR, serves to check availability; **I did not verify** whether any analytics data reaches it. The VPS and S3 storage providers are sub-processors; their contract and the location of their support **not verified**.

**How long they stay:**

| Data | Retention | Source |
|---|---|---|
| `api_metric_1m` | 35 days, by `DROP` of the monthly partition | migration `0005_api_metric_rollup.sql`, E5 spec |
| `api_metric_1h`, `api_metric_1d` | Until the project is erased | migration `0013_keep_aggregates.sql` |
| Web events in Umami (individual) | **7 days** (#198; 183 before): the rollup job (`services/rollup`) deletes older events, their properties and sessions, only after their day is in the aggregates (`UMAMI_RETENTION_DAYS`). An existing install keeps its old value until the operator changes it | `services/rollup/main.go`, `docs/umami.md` |
| Web aggregates (`web_metric_day`, `web_metric_hour`, `web_metric_dimension`) | Until the project is erased. Counts per site and day or hour; no visitor or session ID, IP, User-Agent or URL. Per day they also hold the number of visitors per country, device class, browser and referrer domain, and the number of occurrences per custom event name and per wallet module ID; referrer domains and event names are stored as sent | `services/rollup/web.go`, decision 0019 |
| Account, sessions, sites, keys | Deleted when the project is erased with `operator.sh erase-project` (the account only with `--owner-account`); the account and operator screens that did the same were removed in #186 | `scripts/operator.mjs`, `src/lib/data/erasure.ts` |
| `visitor_erasure_request` (site, visitor token of the day, day) | Until the next run of the rollup job, 15 minutes by default (`ROLLUP_INTERVAL`). The job needs its web part on (`UMAMI_DATABASE_URL`) to empty it | migration `0014_visitor_erasure.sql`, decision 0021 |
| `operator_invite` | Until it is accepted, cancelled or replaced; expired ones are deleted on the next run of the admin script (the link is valid for 3 days) | `scripts/operator.mjs`, ADR 0017 |
| `audit_log` | Forever, **anonymized** on account deletion: `actor_user_id` becomes `[erased]`, the only change the trigger accepts (migration `0009_erasure.sql`) | schema |
| Backups (optional) | WAL-G: one base backup a day (03:00 UTC) and the newest `WALG_RETAIN_FULL` (default 7) kept, plus the continuous WAL between them, encrypted on the client. Erased data stays in the backups until it leaves the window: **about 7 days** with the defaults | `infra/compose/postgres/backup.sh`, ADR 0016 |

The rollup service (`services/rollup`) and the collector have been in `infra/compose/prod.yaml` since 16 November 2026 (ADR 0012). The API retention described above is implemented and tested, but no real production has been applied yet. The Caddy vhost does not configure an access log and logs only critical errors; so the headers, including the ingest key (`Authorization`), are not written by the proxy.

## 7. Right to erasure and other rights

### 7.1 Position

- **Individual web events are treated as personal data for the 7 days they exist.** They are pseudonymised, not anonymous: each one keeps a session ID valid for one UTC day, the browser, operating system, device class and country, the page path, the referrer, the time and any custom event properties. The daily key is destroyed at midnight UTC, but erasing the key does not by itself make event-level data anonymous ([EDPB Guidelines 01/2025](https://www.edpb.europa.eu/system/files/2025-01/edpb_guidelines_202501_pseudonymisation_en.pdf), paragraph 22, consultation version).
- **The counts that remain are treated as anonymous.** They hold no row per visitor, and the events behind them are deleted ([Opinion 05/2014](https://ec.europa.eu/justice/article-29/documentation/opinion-recommendation/files/2014/wp216_en.pdf) of the Article 29 Working Party uses the same test: raw data deleted, only aggregates kept). Two limits: a value seen once stays as a count of 1, and referrer domains and custom event names are stored as the site sent them, so a site that puts personal data in an event name keeps it until `erase-visitor` is run with that name or the project is erased.
- **The set of people who can exercise erasure is kept small by design** (RFP 3.2). After the UTC day of a visit, neither the site, the operator nor whoever holds the database can recompute which session was theirs. [GDPR article 11](https://gdpr-info.eu/art-11-gdpr/) covers this case: the controller need not collect more data just to identify someone, and says so to the person when it can.

### 7.2 Why a visitor cannot be found from who they are

- The browser stores no identifier, the gateway drops any `id` the client sends, and the full IP is not stored.
- Umami 3.4.1 derives the `session_id` as `uuid5(sha512(website_id, ip, user_agent, salt, distinct_id, APP_SECRET))`, where `ip` is already truncated (checked in the source code, tag `v3.4.1`, `src/app/api/send/route.ts` and `src/lib/crypto.ts`). The salt is the hash of a date (`SALT_ROTATION=day`), so on its own it would let whoever holds `APP_SECRET` recompute an ID later.
- Since [decision 0018](decisions.md#0018-daily-random-key-for-the-umami-session-id) the gateway fills `distinct_id` with a visitor token: an HMAC of the site, the UTC day, the truncated IP and the User-Agent, keyed with 32 random bytes that exist only in its memory and are replaced at each UTC day boundary (`services/ingest-web/internal/dailykey`). Once the key is gone, nobody can recompute a past `session_id` or tell that sessions of different days belong to the same person. The rollup job blanks the stored token after its day ends. While a visitor's erasure request could not be honoured, the tokens of past days are kept until a run honours it ([decision 0021](decisions.md#0021-erasure-asked-by-the-visitor-from-the-script)).
- Sessions stored before that decision keep the old derivation until retention removes them, or until `UMAMI_APP_SECRET` is changed and the old value destroyed ([`runbooks/secret-rotation.md`](runbooks/secret-rotation.md)).

**The exception is data the site itself sent.** If a path or an event property identifies someone (`/profile/maria`), that person's events can be found by that value while they exist. The guides tell sites not to send such data.

### 7.3 Answering a visitor's erasure request

The site is the controller and answers the visitor; whoever operates the instance is the processor and helps ([article 28(3)(e)](https://gdpr-info.eu/art-28-gdpr/)). The deadline is one month from receipt ([article 12(3)](https://gdpr-info.eu/art-12-gdpr/)).

**If the visitor is on the site, the button to refuse already erases today's visits** (script v1.8.0, see below). The steps that follow are for what it does not reach: earlier days, another browser or network, or a site on an older script version.

1. **The site records the date of the request** and asks only whether the visitor can give a value that appears in the data, such as a page path with their name. It does not ask for an identity document: that would not help to find anything.
2. **If the visitor gives such a value,** the site passes it to the operator, who runs:

   ```bash
   sudo ./operator.sh erase-visitor --slug <slug>         # asks for the value and shows what it found
   sudo ./operator.sh erase-visitor --slug <slug> --yes   # asks again and erases
   ```

   It searches that project's events for the value: the page path and the referrer's path (whole segments, so `/profile/maria` also finds `/profile/maria/settings` but not `/profile/mariana`), query parameters and `utm_*` from older script versions, event names and event properties. It deletes **every session that contains it**, with all its events and properties, because a session is one visitor on one UTC day. It also deletes the statistics named after the value (a custom event, a referrer domain or a wallet). The other counts stay, since they hold no visitor. The value is asked for, not passed as an argument, so that it stays out of the shell history; it is never recorded. `audit_log` gets `visitor.erased` with the counts only. Events older than 7 days are already gone.
3. **If not,** there is nothing to search for. The site answers within the month that it cannot identify the visitor's events, and why; that individual events are deleted after 7 days; that only counts remain; and that the visitor may complain to a supervisory authority ([article 12(4)](https://gdpr-info.eu/art-12-gdpr/)).
4. **If the visit was today (UTC) and the request cannot wait until midnight,** the operator restarts the gateway (`compose restart ingest-web`), which destroys the day's key at once. Visitors who return that day are counted twice.

Text the site can adapt for step 3:

> We measure visits with stellytics, which sets no cookie and stores no identifier in your browser. Your full IP address is never stored. The button "Do not count my visits" on our privacy page stops the measurement and erases your visits of that day. For earlier days we cannot tell which visits were yours, because the key that could link them to you exists only in memory and is destroyed at the end of each day (UTC). Individual visit records are deleted after 7 days; after that only totals remain. If you know of a page address or other value on our site that identifies you, send it to us and we will delete the records that contain it. You may also complain to your data protection authority.

**Objection to future measurement** ([article 21](https://gdpr-info.eu/art-21-gdpr/)): since script v1.7.0 the visitor can refuse by themselves. The site puts a button on its privacy page that calls `window.stellytics.optOut()`; from then on that browser sends nothing, on any page of the same origin. A browser with Global Privacy Control on is never measured, whatever the script version: the gateway drops its events. The refusal is kept in `localStorage` as the word `out`, with no identifier; it is lost if the visitor clears the site's data or uses another browser.

**Erasure by the visitor** ([article 17(1)(c)](https://gdpr-info.eu/art-17-gdpr/), [decision 0021](decisions.md#0021-erasure-asked-by-the-visitor-from-the-script)): since script v1.8.0 the same `optOut()` asks the gateway to erase what that browser sent on the current UTC day. The visitor gives nothing that identifies them: the gateway derives the day's visitor token from the request itself (site, truncated IP and User-Agent) and the rollup job deletes the sessions with that token, and their events, on its next run (15 minutes by default). It reaches only the current day, from the same network and browser, and only the visits made since the gateway last started; a browser that was not being counted (already refused, consent never given, or Global Privacy Control on) sends nothing. The gateway accepts the request only from a page of the site's own domain, and no answer depends on whether anyone visited.

### 7.4 What can be erased today

| What | How | Who |
|---|---|---|
| Individual web events and their sessions | Automatic, after 7 days (`services/rollup`, [`umami.md`](umami.md)) | Nobody has to act |
| Everything a project collected, counts included | `operator.sh erase-project --slug <slug>`: shows what it would erase, and erases only with `--yes`. The sites leave Umami (`DELETE /api/websites/:id`) and their counts leave with the site rows | The operator, at the project's request |
| The project owner's account | The same command with `--owner-account` | The operator, at the owner's request |
| A visitor's own visits of the current UTC day, since the gateway last started | The button to refuse, with script v1.8.0 (`optOut()`); erased within 15 minutes | The visitor |
| One visitor's visits, found by a value they give | `operator.sh erase-visitor --slug <slug>`: shows what it found, and erases only with `--yes` (section 7.3, step 2) | The operator, at the site's request |

Archiving a site (`site.archived_at`) only stops ingestion and takes it off the dashboards; it erases nothing. The screens for deleting one's own account and for the SCF operator to erase a project were removed with the signed-in pages (#186); their functions (`deleteOwnAccount` and `purgeTenantData`, in `src/lib/data/erasure.ts`) and tests remain.

### 7.5 Portal accounts

The platform is the controller. In this version accounts exist only when the admin command creates them (section 3.3).

- **Erasure** (`--owner-account`) deletes, in order: the project's sites in Umami, the site, service and key rows, the API metrics (`api_metric_purge_tenant`, migration `0009`), the SCF read keys the user created, and the user's row, with session, password and membership by cascade. The project row stays as `removed`, without data.
- **`audit_log`:** every action of the user gets `actor_user_id = [erased]`, the only change the trigger accepts. Other content of the log cannot be corrected, by design.
- **Access, rectification, portability, restriction and objection:** no screen. Whoever operates the instance handles the request by hand in the `stellytics` database, within the same one-month deadline.

### 7.6 Known limits

- **Backups:** erased data stays in the backups until it leaves the window (`WALG_RETAIN_FULL`, about 7 days with the defaults, section 6). A restore to the latest state replays the erasures; a restore to an earlier point in time brings back what was erased after it, and the steps in [`runbooks/backup-and-restore.md`](runbooks/backup-and-restore.md) erase it again. Restored session IDs are as unrecoverable as live ones, once the secret used before decision 0018 is destroyed.
- **Erasing a visitor can take other visitors along.** If other people opened the same page (`/profile/maria`), nothing stored tells their visits from Maria's, so all of them go. The command shows how many of the stored visits match before erasing. Today's statistics lose those visits; closed days keep their counts.
- **What the visitor's own erasure does not reach:** days before today (UTC); visits made before the gateway last restarted, which every deploy of a new gateway does; and visits made from another network or another browser version. Whoever shares the network and the exact browser is the same session and is erased too. The script gets no confirmation; if the request is lost, the events leave with the 7-day retention.
- **What `erase-visitor` does not reach:** a value inside a longer text that is not a path or a query parameter (`"bought by maria"`), and API routes, which hold no web visitor (section 3.2).
- **Interrupted erasure:** `erase-visitor` can simply be run again. In `erase-project`, the sites leave Umami before the database. If the database part fails, run the command again (a 404 from Umami counts as success).
- **Projects with more than one member:** today each project has one. If invites are implemented, the rule that deleting the owner erases the project needs review.

## 8. Jurisdictions: where opt-in is needed

RFP 3.2 asks for the jurisdictions where the solution would not be compliant without end-user opt-in. This section answers with the project's position, from the sources linked below, read on 14 and 15 December 2026. It is not legal advice, and it holds only for the configuration described here, with **script v1.7.0 or newer**.

**In short:** opt-in is needed in Germany and in the EU/EEA countries not listed in 8.2. It is not needed in France, Spain, Italy, the Netherlands, the United Kingdom, Switzerland, Brazil and California, under the conditions in the table.

### 8.1 What the answer depends on

Two sets of rules apply, and not using cookies settles only part of the first:

- **Access to the visitor's device.** Article 5(3) of the ePrivacy Directive asks for consent to store or read information on a device, with narrow exceptions. The script reads `screen`, `document.title`, `document.referrer` and the page address, and sends them. The EDPB says JavaScript that makes the browser send such information falls within the article ([Guidelines 2/2023](https://www.edpb.europa.eu/system/files/2024-10/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_en_0.pdf), version 2, paragraph 33), even when the gateway discards part of it on arrival. Each country decides how its exceptions treat audience measurement.
- **Processing of personal data.** Under the GDPR and similar laws, the position is that the site relies on its legitimate interest in knowing how its pages are used, not on consent. This requires informing visitors and honouring objections.

Storing the visitor's choice is not itself a reason to ask for consent. The CNIL recommends exactly that to make a refusal last ([self-assessment tool, July 2025](https://www.cnil.fr/sites/default/files/2025-07/outil_d_auto-evaluation_mesure_d_audience.pdf), page 4), and the UK law lists a record of the visitor's selections as strictly necessary ([Schedule A1, paragraph 4(2)(e)(ii)](https://www.legislation.gov.uk/ukpga/2025/18/schedule/12)).

The position assumes that the site:

- uses stellytics **only to measure its own audience**, and does not combine the data with other sources;
- tells visitors about it in its privacy policy, with a button or link to refuse ([how](guide/script-tag.md#let-visitors-refuse));
- uses custom events only for what a visitor does on the page, such as a click or a choice, and sends no personal data in paths, names or properties;
- has the data processing agreement with the operator (open, section 9).

A site that does otherwise needs its own assessment, in any country.

### 8.2 Position per jurisdiction

| Jurisdiction | Compliant without opt-in? | Why | What the site must do |
|---|---|---|---|
| **France** | **Yes** | The CNIL exempts audience measurement done only for the site, with anonymous statistics and no cross-site tracking ([CNIL, 4 July 2025](https://www.cnil.fr/fr/cookies-et-autres-traceurs/regles/cookies-solutions-pour-les-outils-de-mesure-daudience)). Section 8.3 compares its criteria with the code | Inform visitors and show the button to refuse in the privacy policy |
| **Spain** | **Yes** | The AEPD treats audience measurement as strictly necessary when it is done only for the publisher, with anonymous statistics, and is neither combined with other data nor passed to third parties ([guide, January 2024](https://www.aepd.es/guias/guia-cookies-analiticas-externas.pdf)). Its list of allowed measures is closed: pages, referrer, device, browser, screen size, country or area, clicks and selections. Anything else needs consent | Inform visitors, keep custom events to clicks and selections, and document the assessment of the configuration |
| **Italy** | **Yes** | The Garante treats analytics like technical cookies when the data cannot single out one device (it accepts masking at least the last IPv4 octet), serves only aggregate statistics of one site, and the provider neither combines it nor passes it on ([guidelines of 10 June 2021](https://www.garanteprivacy.it/home/docweb/-/docweb-display/docweb/9677876), section 7.2). The text speaks of cookies; applying it to a script without cookies is our reading | Inform visitors |
| **Netherlands** | **Yes** | Article 11.7a of the Telecommunications Act exempts analytics with little or no effect on privacy. The Dutch authority confirms that no consent is needed when the data only shows how the site is visited, to improve it ([Autoriteit Persoonsgegevens](https://www.autoriteitpersoonsgegevens.nl/themas/internet-slimme-apparaten/cookies)). It gives no technical criteria | Inform visitors in the privacy policy |
| **United Kingdom** | **Yes**, with two open points (8.4) | Since 5 February 2026 there is an exception for statistics used to improve one's own service or website. It asks for clear information and a simple, free way to object ([Data (Use and Access) Act 2025, Schedule 12](https://www.legislation.gov.uk/ukpga/2025/18/schedule/12), paragraph 5 of the new Schedule A1) | Inform visitors and show the button to refuse from the first visit |
| **Switzerland** | **Yes** | Opt-in is not the general rule, but article 45c of the Telecommunications Act requires telling visitors the purpose and letting them refuse ([FDPIC guide, version 1.1, 6 October 2025](https://www.edoeb.admin.ch/dam/de/sd-web/brLL9rM3ny9d/Leitfaden%20des%20ED%C3%96B%20betreffend%20Datenbearbeitungen%20mittels%20Cookies%20und%20%C3%A4hnlichen%20Technologien%20V.%201.1%20vom%2006.10.2025_DE.pdf), sections 2.1, 3.7.2 and 3.8.2) | Inform visitors and show the button to refuse |
| **Brazil** | **Yes** | The ANPD accepts legitimate interest for audience measurement with aggregated data, no profiles and no combination with other tracking. Its example offers the visitor a way to object ([cookie guide, October 2022](https://www.gov.br/anpd/pt-br/centrais-de-conteudo/materiais-educativos-e-publicacoes/guia-orientativo-cookies-e-protecao-de-dados-pessoais.pdf), example 4) | Inform visitors and show the button to refuse |
| **California** | **Yes** | The law works by opt-out of the sale or sharing of data ([Attorney General](https://oag.ca.gov/privacy/ccpa)), and the duty to honour Global Privacy Control is on businesses that sell or share it ([CCPA regulations](https://cppa.ca.gov/regulations/pdf/ccpa_regs_coic.pdf), section 7025). stellytics does neither, and honours the signal anyway | Inform visitors in the privacy policy, if the law applies to the business |
| **Germany** | **No** | Section 25 of the [TDDDG](https://www.gesetze-im-internet.de/ttdsg/__25.html) has no exception for audience measurement. The authorities decline to exempt it in general, and say even simple visitor counts are not automatically part of the service the user asked for ([DSK guidance, version 1.2](https://www.datenschutzkonferenz-online.de/media/oh/OH_Digitale_Dienste.pdf), paragraphs 87 to 90). The rule applies even to data that is not personal (paragraph 26) | Add `data-consent="auto"` or `"required"` to the tag (8.5) |
| **Rest of the EU/EEA** | **Treated as no** | The directive itself has no exception for audience measurement. Other authorities may have one, but they were not checked | The same as in Germany |

**Any jurisdiction not in the table was not checked.** A site with visitors there must not assume that opt-in is unnecessary.

### 8.3 The French criteria, one by one

The CNIL's [self-assessment tool](https://www.cnil.fr/sites/default/files/2025-07/outil_d_auto-evaluation_mesure_d_audience.pdf) (July 2025) is the most detailed list of the sources above. It says that a technical measure may be replaced by another that meets the same goal, if the provider explains it.

| Criterion | What the code does |
|---|---|
| Refusal through a button or link in the privacy policy, and it lasts | `optOut()` and the stored choice; the site adds the button |
| No `utm_*` or campaign identifier | The script sends no query string |
| Referrer limited to the host | Only scheme and host |
| At most three **kinds** of event: presence on a page, use of a feature (a click, with its label), and time or scroll statistics | Page views are the first kind. Custom events and wallet connections are the second, as long as the site uses them for actions on the page. The third is not collected |
| Browser and system data minimised | Browser name, operating system, device class. The screen size is read only to tell a laptop from a desktop (Umami, `src/lib/detect.ts`), for the device breakdown RFP 3.2 asks for, and is blanked within minutes |
| IP without at least the last octet, after locating at city level at most | Truncated before locating; only the country is kept |
| An identifier made from the device includes the site and expires | It includes the site and lasts one UTC day (section 7.2) |
| No session replay, no reach measurement, no raw data pooled between clients | None of them exists |
| Only anonymous statistics: rounded to the nearest ten or, failing that, an analysis of why they are anonymous | **Not rounded.** The analysis is section 7.1, with its limit: a value seen once stays as a count of 1 |
| Processing agreement and a contact point | Contact: [`support.md`](support.md). **The agreement is open** (section 9) |

The CNIL and the AEPD recommend keeping the **collected** data for at most 25 months. Here that is the events, kept for 7 days. The counts have no such limit because the position is that they are anonymous (section 7.1).

### 8.4 What is still uncertain

- **What the SCF sees.** SCF operators read each project's totals (section 5). Spain and Italy forbid passing the data to third parties, and the United Kingdom forbids sharing "any information" collected except with someone who helps improve the site (paragraph 5(1)(c)). The position is that totals with no personal data are not the data those rules protect. The CNIL supports it: it says reusing data that was effectively anonymised needs no consent (self-assessment tool, page 2). **No UK, Spanish or Italian source read says the same.**
- **The 7 days of events in the United Kingdom.** The ICO's guidance could not be opened. Search extracts of it say the exception does not cover keeping individual-level data after it has been aggregated, and here each event stays for up to 7 days after its day is counted. Someone must read the guidance before a UK site relies on this row. If it is confirmed, the operator can lower `UMAMI_RETENTION_DAYS` to 2, the minimum.
- **The EU rules may change.** The Commission proposed in 2025 to exempt a site's own audience measurement from consent, and the Council agreed a negotiating position on 21 October 2026 that keeps that exemption; the Parliament had not adopted its own ([secondary source](https://lawandtechnology.eu/en/digital-omnibus-council-mandate-personal-data-cookies-incidents/)). Nothing changes until it is law.

### 8.5 What this means in practice

- **Every site** adds the notice and the button to refuse. With that, the default tag is enough for the countries marked "Yes".
- **A site with visitors in Germany, in an EU/EEA country not listed or in a country nobody checked** adds `data-consent` to the tag and calls `optIn()` from its consent banner. It has two values:
  - **`auto`** (script v1.9.0 or newer): stellytics applies the table in 8.2 by the visitor's country. Where the answer is "Yes", it measures without asking, as the default tag does. Everywhere else it waits for `optIn()`. `stellytics.needsConsent()` tells the banner whether to appear ([how](guide/script-tag.md#ask-for-consent-only-where-it-is-needed)).
  - **`required`**: it waits for `optIn()` in every country.
- **What `auto` counts as needing consent:** every jurisdiction without a "Yes" in 8.2, an IP whose country is unknown, and a gateway that does not answer. In the United States only California has a "Yes", so the other states are asked.
- **How the country is found:** the gateway looks up the truncated IP in memory, with the same database Umami uses, and answers only whether consent is needed. It does not store, log or send the country ([decision 0022](decisions.md#0022-consent-asked-by-country)). This takes one request before the visitor chooses, with the site ID and nothing read from the device. Our reading is that it needs no consent, since it only serves to know whether to ask; no source read says so.
- **Its limit:** the country of an IP can be wrong, for example behind a VPN. A site that cannot accept that uses `required`.

### 8.6 Transfers

The code sends no visitor data outside the operator's server: the gateway talks only to the internal Umami, and Umami's telemetry is off (`DISABLE_TELEMETRY` in `infra/compose/prod.yaml`). Where the server is matters too. The proof of concept runs in Brazil, so a European site using it would send its visitors' data outside the EU. The Commission recognised Brazil's protection as adequate on 26 January 2026 ([Implementing Decision (EU) 2026/179](https://eur-lex.europa.eu/eli/dec_impl/2026/179/oj/eng)), so this transfer needs no extra safeguard, but the site must tell its visitors about it. Production moves to an EU region in Tranche 1 (section 6).

## 9. Positions taken and what is still open

**Settled in this document:**

| Question | Position | Section |
|---|---|---|
| Are individual events personal data? | Yes, for the 7 days they exist | 7.1 |
| Are the counts personal data? | No, with the limits stated | 7.1 |
| How is a visitor's erasure request answered? | Four steps, within one month | 7.3 |
| Where is opt-in needed? | Germany and the EU/EEA countries not listed in 8.2. `data-consent="auto"` applies it by the visitor's country (8.5). Everywhere else in the table, a notice and the button to refuse | 8.2 |
| Can a visitor refuse? | Yes: `optOut()` in the script, and Global Privacy Control | 7.3 |
| Can a visitor have their data erased without identifying themselves? | Today's visits, by refusing from the same browser and network. Earlier days only with a value that appears in the data; otherwise they leave within 7 days | 7.3 |
| How long is data kept? | 7 days for events; counts until the project is erased | 6 |

**Open, and who closes it:**

| Item | Who | When |
|---|---|---|
| Name the legal entity that operates the instance | Operator | Before the first real project |
| Data processing agreement with each project, covering what the SCF sees | Operator and SCF | Before the first real project |
| List of sub-processors: server, backup storage and, if used, email and monitoring | Operator | Before the first real project |
| Move production to an EU region | Operator | Tranche 1 |
| Write the data incident notification procedure ([`runbooks/vulnerabilities.md`](runbooks/vulnerabilities.md)) | Operator | Before the first real project |
| Privacy notice of the portal | Operator | Before the portal has accounts again |
| Read the ICO guidance on keeping events after they are counted, and on sharing totals (section 8.4) | Maintainers | Before a project with UK visitors relies on section 8.2 |
| Button to refuse on the portal's own home page | Maintainers | Before `DEMO_TENANT_SLUG` makes the home page load the script in production |
| Review sections 8 and 9 when the law or the collected data changes | Maintainers | At each change |

A lawyer's review of these positions is still advisable before production. It is not a step each project has to repeat: a project that keeps to the configuration in section 8.1 can start from the table in section 8.2.

## 10. Files checked

`services/ingest-web/internal/clientip/clientip.go`, `services/ingest-web/internal/relay/relay.go`, `services/ingest-web/internal/fingerprint/fingerprint.go`, `services/ingest-web/handler.go`, `services/ingest-web/main.go` (logs), `services/ingest-web/e2e/privacy_test.go` (read the header and the IP test), `packages/tracker/src/tracker.ts`, `apps/portal/src/lib/auth.ts`, `apps/portal/src/lib/mail.ts`, `apps/portal/src/lib/db/schema.ts`, `apps/portal/src/lib/data/operator/tenants.ts`, `apps/portal/src/lib/data/erasure.ts`, `apps/portal/scripts/operator.mjs`, `infra/caddy/Caddyfile`, `infra/compose/prod.yaml` (list of services), `docs/decisions.md#0004-hosting-and-backup`, `docs/umami.md`, `docs/specs/e5-api-pipeline.md` and `docs/specs/e2-tenants-and-access-control.md` (passages on retention and removal). On 17 November 2026 (#154): the Umami 3.4.1 source code (`src/app/api/send/route.ts`, `src/lib/crypto.ts`, `src/queries/sql/sessions/createSession.ts`, tag `v3.4.1`) for the `session_id` derivation, and the schema of the `umami` database (tables `session` and `website_event`, checked on a database of that version). On 14 December 2026: `src/lib/detect.ts`, `scripts/build-geo.js`, `prisma/schema.prisma` (model `Session`) and the `createSession` call in `src/app/api/send/route.ts`, tag `v3.4.1`, for geolocation and what the session stores; and `getSalt` in `src/lib/crypto.ts`, the `payload.id` schema in `src/app/api/send/route.ts` and `src/lib/api-key.ts` for decision 0018.

On 15 December 2026, for `data-consent="auto"` (v1.9.0, decision 0022): `packages/tracker/src/tracker.ts`, `services/ingest-web/internal/optin` and their tests; the gateway's answer for 14 addresses with the real country database (`TestOptInByCountry`); and a page with the banner from the guide, in Chromium, on a local stack with Umami 3.4.1. A visitor from a French address saw no banner and was counted; one from a German address saw it, and nothing was recorded until they accepted; with Global Privacy Control on, no request was made. It has not been run in production.

On 15 December 2026, for the erasure asked from the script (v1.8.0, decision 0021): `packages/tracker/src/tracker.ts`, `services/ingest-web/handler.go` and `internal/erase`, `services/rollup/erase.go`, migration `0014_visitor_erasure.sql` and their tests; and a rehearsal on a local stack with the real Umami 3.4.1 and the job running every 20 seconds. Two browsers visited a site through the gateway. A page on another origin asked for the erasure from one of them: it got `204` and nothing was queued. The other browser refused on the site itself: its session and three events were gone 5 seconds later, and the first browser's stayed. A code review then found that the production proxy did not publish the route; it does now, and the production stack test (`infra/compose/test/prod-stack-test.sh`) checks that `/x` reaches the gateway through Caddy. It has not been run in production.

On 15 December 2026, for `erase-visitor`: `services/rollup/erase.go`, its tests, and a rehearsal on a local stack with the real Umami 3.4.1. Two browsers visited a site through the gateway with script v1.7.0, one of them opening `/perfil/josé`; `operator.sh erase-visitor` removed that visit (three events and one property) and left the other, which had opened `/perfil/josefina`. Searching one million events took about one second. It has not been run in production.

On 15 December 2026, for script v1.7.0: `packages/tracker/src/tracker.ts`, `services/rollup/web.go` and migration `0013_keep_aggregates.sql`; and, on a local stack with the real Umami 3.4.1, an event with a host-only referrer (`referrer_domain` filled, no path, no query, no language) and a browser that refused (no request sent on that page or the next).

**Not read or tested:** the Umami code beyond the `session_id` derivation and the geolocation path (how it stores the other event fields), the `0002` and `0005` migrations in SQL (only the summaries in the specs), the full code of the collector and the exporter, real execution logs, the real SMTP and monitoring configuration.
