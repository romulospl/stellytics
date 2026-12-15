# Privacy and GDPR

This document describes what the platform does with personal data, from reading the code on `main`, and lists what does not exist yet. It is **not legal advice**. It states the project's position on visitors' rights (section 7) and on where opt-in is needed (section 8), with sources; the roles (controller and processor, section 2) are a proposal. What was not checked is marked as such. It addresses issue [#40](https://github.com/romulospl/stellytics/issues/40).

Conventions: "verified" means the statement was checked against the code or configuration cited next to it. "Not verified" means it depends on third-party behaviour (Umami, the SMTP provider, the VPS and S3 storage providers) or on something the repository does not have yet.

Sections verified directly in the code: 3.1 (`tracker.ts`, `relay.go`), 3.3 (`auth.ts`, `schema.ts`) and 4 (`clientip.go`). The others combine code, specs and ADRs, as stated in each one.

> **Current state of the portal (since #186):** it is public and read-only, with no sign-up, no sign-in and no account or operator pages. Wherever this document describes accounts, sessions or erasure, it says what the code holds and what can actually be run in this version.

## 1. Summary

- **Visitors, in short:** visitor events are pseudonymised at collection: the session ID depends on a random key that exists only in the gateway's memory and is replaced at the end of each UTC day. After that day nobody, including the operator, can link stored events to a person. Raw events are deleted after 7 days; only counts remain.
- **Visitors of tenant sites (web analytics):** no cookie, no `localStorage`/`sessionStorage`, no persistent identifier in the browser. The full IP is never stored: the gateway truncates it before relaying to Umami. Since [decision 0018](decisions.md#0018-daily-random-key-for-the-umami-session-id) the session ID that groups a visitor's events is valid for one UTC day and cannot be recomputed afterwards, so "unique visitors" are counted per day.
- **Visitors of the portal itself:** the public home page (`/`) loads the same tracking script, with the same handling as tenant sites, when the public demo uses a real project (`DEMO_TENANT_SLUG`). That project's numbers are public at `/demo`, `/operator` and its public card (`/p/<slug>`); they are aggregates, with no per-visitor data.
- **Tenant API calls (API analytics):** only counters and histograms per route, method and status, every minute. Traces, spans and logs are dropped.
- **Portal users (email, name, hashed password):** these are personal data and live in the `stellytics` database. In this version nobody can sign up or sign in through the portal; accounts exist only when the admin command creates them (section 3.3). The session layer does not store the IP.
- **Where they would live:** in the region of the VPS and of the S3 backup bucket that the operator chooses; the proof of concept runs in **Brazil** and production moves to an **EU region** in Tranche 1.
- **Erasure:** two paths can be run in this version: whoever operates the server erases a project, and optionally its owner's account, with `operator.sh erase-project` (#154); and automatic retention deletes individual web events older than 7 days, keeping only daily and hourly counts (section 6). The screens for deleting one's own account and for the operator to erase a project were removed with the signed-in pages (#186); their code remains. There is no command to erase the data of one specific visitor: section 7 explains why, and how such a request is answered.

## 2. Roles (proposal to validate)

| Data | Who decides purpose and means (proposed) | Platform's role (proposed) |
|---|---|---|
| Visitor events from the tenant's sites and the tenant's API metrics | The project (tenant), which installs the script or OpenTelemetry | **Processor** |
| Portal account (email, name, password, sessions) | The platform itself | **Controller** |
| `audit_log` and operation records (project removal, keys) | The platform | **Controller** |

Consequences to handle with legal counsel, **not resolved here**: who is the legal entity that operates the instance (the repository is open source; whoever hosts it takes on the role), a data processing agreement (DPA) with each tenant, the text of the portal's privacy notice and guidance to tenants on the notice they must give their own visitors. SCF operators see data from every project (section 5); the relationship between the SCF and each tenant also needs to be defined.

## 3. What is collected and where it lives

### 3.1 Web analytics

The `packages/tracker` script sends one page view per load (and per route change in an SPA) with these fields (`packages/tracker/src/tracker.ts`): `website` (site ID), `hostname`, `url` (path plus only the `utm_*` parameters; the rest of the query string is discarded), `referrer` (origin and path, without query or fragment; empty if it is the same page), `title`, `language` (`navigator.language`) and `screen` (width x height). The JS execution proof goes along with it, and the gateway does not relay it. A custom event (`window.stellytics.event`) carries the same fields plus its `name` and `data` (up to 10 properties of limited size). The opt-in Wallets Kit adapter (`window.stellytics.wallets`) sends two such events: `wallet_selected`, with the wallet module's ID (for example `freighter`; never an address), and `wallet_disconnected`.

The gateway (`services/ingest-web/internal/relay/relay.go`) rebuilds the payload with only these fields (and the `name` and `data` of a custom event, which Umami stores in `website_event` and `event_data`) and relays it to Umami with the original `User-Agent` and the **already truncated** IP in a header. It never relays `ip`, `userAgent`, `id` or `timestamp` sent by the client. Since decision 0018 it does not relay `title` either: the script still sends it, and the gateway drops it (`TestSendDropsTitle`), so no page title is stored.

Umami (v3.4.1, unpatched, `docs/umami.md`) stores the events in the `umami` database. Checked in the v3.4.1 source code (14 December 2026): `src/lib/detect.ts` geolocates the truncated IP with the bundled **GeoLite2-City** database (MaxMind, through the `maxmind` package; the image build downloads it in `scripts/build-geo.js`), and `src/app/api/send/route.ts` passes the result to `createSession`, which writes **country, region and city** to the `session` table (`country` char(2), `region` varchar(20), `city` varchar(50), each indexed per site and date; `prisma/schema.prisma`, model `Session`). The same row holds `browser`, `os`, `device`, `screen` and `language`, all tied to the `session_id`. The `website_event` table has no geolocation columns. So each stored session carried a city-level location derived from the truncated IP, more than the country the RFP asks for (section 3.2 of the RFP). Since decision 0018 the rollup job blanks `region`, `city`, `screen` and `language` on every run, and the visitor token in `distinct_id` once its UTC day has ended (`trimUmamiSessions` in `services/rollup/main.go`); a session holds the first four for at most one rollup interval (15 minutes by default). What stays per session is the browser, the operating system, the device class and the country. It was also verified that the session's country comes from the truncated IP and that the full IP does not appear in any text column of the `umami` and `stellytics` databases (`services/ingest-web/e2e/privacy_test.go`, runs in the CI `compose` job). Not verified against a live database: only the source code was read.

Point of attention: `url` is data that the tenant's page defines. A path such as `/profile/maria@example.com` would be stored. The script already discards the query string (except `utm_*`), and the gateway drops the page title, but the tenant should avoid personal data in paths. The names and properties of custom events are the tenant's too.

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
| `api_metric_1h`, `api_metric_1d` | 25 months | same |
| Web events in Umami (individual) | **7 days** (#198; 183 before): the rollup job (`services/rollup`) deletes older events, their properties and sessions, only after their day is in the aggregates (`UMAMI_RETENTION_DAYS`). An existing install keeps its old value until the operator changes it | `services/rollup/main.go`, `docs/umami.md` |
| Web aggregates (`web_metric_day`, `web_metric_hour`, `web_metric_dimension`) | 25 months, or until the project is erased. Counts per site and day or hour; no visitor or session ID, IP, User-Agent or URL. Per day they also hold the number of visitors per country, device class, browser and referrer domain, and the number of occurrences per custom event name and per wallet module ID; referrer domains and event names are stored as sent | `services/rollup/web.go`, decision 0019 |
| Account, sessions, sites, keys | Deleted when the project is erased with `operator.sh erase-project` (the account only with `--owner-account`); the account and operator screens that did the same were removed in #186 | `scripts/operator.mjs`, `src/lib/data/erasure.ts` |
| `operator_invite` | Until it is accepted, cancelled or replaced; expired ones are deleted on the next run of the admin script (the link is valid for 3 days) | `scripts/operator.mjs`, ADR 0017 |
| `audit_log` | Forever, **anonymized** on account deletion: `actor_user_id` becomes `[erased]`, the only change the trigger accepts (migration `0009_erasure.sql`) | schema |
| Backups (optional) | WAL-G: one base backup a day (03:00 UTC) and the newest `WALG_RETAIN_FULL` (default 7) kept, plus the continuous WAL between them, encrypted on the client. Erased data stays in the backups until it leaves the window: **about 7 days** with the defaults | `infra/compose/postgres/backup.sh`, ADR 0016 |

The rollup service (`services/rollup`) and the collector have been in `infra/compose/prod.yaml` since 16 November 2026 (ADR 0012). The API retention described above is implemented and tested, but no real production has been applied yet. The Caddy vhost does not configure an access log and logs only critical errors; so the headers, including the ingest key (`Authorization`), are not written by the proxy.

## 7. Right to erasure and other rights

### 7.1 Position

- **Individual web events are treated as personal data for the 7 days they exist.** They are pseudonymised, not anonymous: each one keeps a session ID valid for one UTC day, the browser, operating system, device class and country, the page path, the referrer, the time and any custom event properties. The daily key is destroyed at midnight UTC, but erasing the key does not by itself make event-level data anonymous ([EDPB Guidelines 01/2025](https://www.edpb.europa.eu/system/files/2025-01/edpb_guidelines_202501_pseudonymisation_en.pdf), paragraph 22, consultation version).
- **The counts that remain are treated as anonymous.** They hold no row per visitor, and the events behind them are deleted ([Opinion 05/2014](https://ec.europa.eu/justice/article-29/documentation/opinion-recommendation/files/2014/wp216_en.pdf) of the Article 29 Working Party uses the same test: raw data deleted, only aggregates kept). Two limits: a value seen once stays as a count of 1, and referrer domains and custom event names are stored as the site sent them, so a site that puts personal data in an event name keeps it for 25 months.
- **The set of people who can exercise erasure is kept small by design** (RFP 3.2). After the UTC day of a visit, neither the site, the operator nor whoever holds the database can recompute which session was theirs. [GDPR article 11](https://gdpr-info.eu/art-11-gdpr/) covers this case: the controller need not collect more data just to identify someone, and says so to the person when it can.

### 7.2 Why a visitor cannot be found from who they are

- The browser stores no identifier, the gateway drops any `id` the client sends, and the full IP is not stored.
- Umami 3.4.1 derives the `session_id` as `uuid5(sha512(website_id, ip, user_agent, salt, distinct_id, APP_SECRET))`, where `ip` is already truncated (checked in the source code, tag `v3.4.1`, `src/app/api/send/route.ts` and `src/lib/crypto.ts`). The salt is the hash of a date (`SALT_ROTATION=day`), so on its own it would let whoever holds `APP_SECRET` recompute an ID later.
- Since [decision 0018](decisions.md#0018-daily-random-key-for-the-umami-session-id) the gateway fills `distinct_id` with a visitor token: an HMAC of the site, the UTC day, the truncated IP and the User-Agent, keyed with 32 random bytes that exist only in its memory and are replaced at each UTC day boundary (`services/ingest-web/internal/dailykey`). Once the key is gone, nobody can recompute a past `session_id` or tell that sessions of different days belong to the same person. The rollup job blanks the stored token after its day ends.
- Sessions stored before that decision keep the old derivation until retention removes them, or until `UMAMI_APP_SECRET` is changed and the old value destroyed ([`runbooks/secret-rotation.md`](runbooks/secret-rotation.md)).

**The exception is data the site itself sent.** If a path or an event property identifies someone (`/profile/maria`), that person's events can be found by that value while they exist. The guides tell sites not to send such data.

### 7.3 Answering a visitor's erasure request

The site is the controller and answers the visitor; whoever operates the instance is the processor and helps ([article 28(3)(e)](https://gdpr-info.eu/art-28-gdpr/)). The deadline is one month from receipt ([article 12(3)](https://gdpr-info.eu/art-12-gdpr/)).

1. **The site records the date of the request** and asks only whether the visitor can give a value that appears in the data, such as a page path with their name. It does not ask for an identity document: that would not help to find anything.
2. **If the visitor gives such a value,** the site passes it to the operator, who deletes the matching rows by hand in the `umami` database (`event_data`, `website_event` and `session`, by `session_id`). There is no screen or command for this, and the procedure has not been rehearsed. Events older than 7 days are already gone.
3. **If not,** nothing has to be deleted by hand. The site answers within the month that it cannot identify the visitor's events, and why; that individual events are deleted after 7 days; that only counts remain; and that the visitor may complain to a supervisory authority ([article 12(4)](https://gdpr-info.eu/art-12-gdpr/)).
4. **If the visit was today (UTC) and the request cannot wait until midnight,** the operator restarts the gateway (`compose restart ingest-web`), which destroys the day's key at once. Visitors who return that day are counted twice.

Text the site can adapt for step 3:

> We measure visits with stellytics, which sets no cookie and stores no identifier in your browser. Your full IP address is never stored. We cannot tell which visits were yours, because the key that could link them to you exists only in memory and is destroyed at the end of each day (UTC). Individual visit records are deleted after 7 days; after that only totals remain. If you know of a page address or other value on our site that identifies you, send it to us and we will delete the records that contain it. You may also complain to your data protection authority.

**Objection to future measurement** ([article 21](https://gdpr-info.eu/art-21-gdpr/)): the script has no opt-out and does not read browser signals such as Global Privacy Control. Until it does, the only way to honour an objection is for the site not to load the script for that visitor. Section 8 says where this matters most.

### 7.4 What can be erased today

| What | How | Who |
|---|---|---|
| Individual web events and their sessions | Automatic, after 7 days (`services/rollup`, [`umami.md`](umami.md)) | Nobody has to act |
| Everything a project collected, counts included | `operator.sh erase-project --slug <slug>`: shows what it would erase, and erases only with `--yes`. The sites leave Umami (`DELETE /api/websites/:id`) and their counts leave with the site rows | The operator, at the project's request |
| The project owner's account | The same command with `--owner-account` | The operator, at the owner's request |
| One visitor's events, found by a value they give | By hand in the database (section 7.3, step 2) | The operator, at the site's request |

Archiving a site (`site.archived_at`) only stops ingestion and takes it off the dashboards; it erases nothing. The screens for deleting one's own account and for the SCF operator to erase a project were removed with the signed-in pages (#186); their functions (`deleteOwnAccount` and `purgeTenantData`, in `src/lib/data/erasure.ts`) and tests remain.

### 7.5 Portal accounts

The platform is the controller. In this version accounts exist only when the admin command creates them (section 3.3).

- **Erasure** (`--owner-account`) deletes, in order: the project's sites in Umami, the site, service and key rows, the API metrics (`api_metric_purge_tenant`, migration `0009`), the SCF read keys the user created, and the user's row, with session, password and membership by cascade. The project row stays as `removed`, without data.
- **`audit_log`:** every action of the user gets `actor_user_id = [erased]`, the only change the trigger accepts. Other content of the log cannot be corrected, by design.
- **Access, rectification, portability, restriction and objection:** no screen. Whoever operates the instance handles the request by hand in the `stellytics` database, within the same one-month deadline.

### 7.6 Known limits

- **Backups:** erased data stays in the backups until it leaves the window (`WALG_RETAIN_FULL`, about 7 days with the defaults, section 6). A restore to the latest state replays the erasures; a restore to an earlier point in time brings back what was erased after it, and the steps in [`runbooks/backup-and-restore.md`](runbooks/backup-and-restore.md) erase it again. Restored session IDs are as unrecoverable as live ones, once the secret used before decision 0018 is destroyed.
- **Interrupted erasure:** the sites leave Umami before the database. If the database part fails, run the command again (a 404 from Umami counts as success).
- **Projects with more than one member:** today each project has one. If invites are implemented, the rule that deleting the owner erases the project needs review.

## 8. Jurisdictions: where opt-in is needed

RFP 3.2 asks for the jurisdictions where the solution would not be compliant without end-user opt-in. This section answers with the project's position, from the sources linked below, read on 15 December 2026. It is not legal advice, and it holds only for the configuration described here.

### 8.1 What the answer depends on

Two sets of rules apply, and not using cookies settles only part of the first:

- **Access to the visitor's device.** Article 5(3) of the ePrivacy Directive asks for consent to store or read information on a device, with narrow exceptions. The script stores nothing, but it reads `navigator.language`, `screen`, `document.title`, `document.referrer` and the page address, and sends them. The EDPB says JavaScript that makes the browser send such information falls within the article ([Guidelines 2/2023](https://www.edpb.europa.eu/system/files/2024-10/edpb_guidelines_202302_technical_scope_art_53_eprivacydirective_v2_en_0.pdf), version 2, paragraph 33), even when the gateway discards part of it on arrival. Each country decides how its exceptions treat audience measurement.
- **Processing of personal data.** Under the GDPR and similar laws, the position is that the site relies on its legitimate interest in knowing how its pages are used, not on consent. This requires informing visitors and honouring objections.

The position assumes that the site uses stellytics **only to measure its own audience**, sends no personal data in paths or custom events, and does not combine the data with other sources. A site that does otherwise needs its own assessment, in any country.

### 8.2 Position per jurisdiction

| Jurisdiction | Compliant without opt-in? | Why | What the site must do |
|---|---|---|---|
| **France** | **Yes**, with the conditions met | The CNIL exempts audience measurement done only for the site, producing anonymous statistics, with no cross-site tracking and no combination or transfer of personal data ([guidelines of 17 September 2020](https://www.cnil.fr/sites/default/files/atoms/files/lignes_directrices_de_la_cnil_sur_les_cookies_et_autres_traceurs.pdf), paragraphs 50 and 51). A provider may serve several sites if each one's data is kept apart. It recommends keeping the data for at most 25 months ([CNIL, 4 July 2025](https://www.cnil.fr/fr/cookies-et-autres-traceurs/regles/cookies-solutions-pour-les-outils-de-mesure-daudience)) | Inform visitors in the privacy policy |
| **Germany** | **No** | Section 25 of the [TDDDG](https://www.gesetze-im-internet.de/ttdsg/__25.html) has no exception for audience measurement. The authorities decline to exempt it in general, and say even simple visitor counts are not automatically part of the service the user asked for ([DSK guidance, version 1.2](https://www.datenschutzkonferenz-online.de/media/oh/OH_Digitale_Dienste.pdf), paragraphs 87 to 90). The rule applies even to data that is not personal (paragraph 26) | Load the script only after opt-in |
| **Rest of the EU/EEA** | **Treated as no** | The directive itself has no exception for audience measurement. Other authorities may have one, as France does, but they were not checked | Load the script only after opt-in, unless the national authority exempts this use |
| **United Kingdom** | **Not as shipped** | Since 5 February 2026 there is an exception for statistics used to improve one's own service. It requires clear information and a simple, free way to object, which the script does not offer (secondary sources: [1](https://neobadger.com/resources/counting-heads-without-asking-the-uks-new-analytics-cookie-exemption/), [2](https://pandectes.io/blog/uk-duaa-implementation-what-changes-for-consent-and-cookies/); the Act and the ICO guidance could not be opened) | Inform visitors and offer its own opt-out that stops the script from loading; otherwise, opt-in |
| **Switzerland** | **Not as shipped** | Opt-in is not the general rule, but article 45c of the Telecommunications Act requires telling visitors the purpose and letting them refuse ([FDPIC guide, version 1.1, 6 October 2025](https://www.edoeb.admin.ch/dam/de/sd-web/brLL9rM3ny9d/Leitfaden%20des%20ED%C3%96B%20betreffend%20Datenbearbeitungen%20mittels%20Cookies%20und%20%C3%A4hnlichen%20Technologien%20V.%201.1%20vom%2006.10.2025_DE.pdf), sections 2.1, 3.7.2 and 3.8.2) | The same as in the United Kingdom |
| **Brazil** | **Yes**, with information and a way to object | The ANPD accepts legitimate interest for audience measurement with aggregated data, no profiles and no combination with other tracking. Its example offers the visitor a way to object ([cookie guide, October 2022](https://www.gov.br/anpd/pt-br/centrais-de-conteudo/materiais-educativos-e-publicacoes/guia-orientativo-cookies-e-protecao-de-dados-pessoais.pdf), example 4) | Inform visitors and handle objections (section 7.3) |
| **California** | **Yes** | The law works by opt-out of the sale or sharing of data ([Attorney General](https://oag.ca.gov/privacy/ccpa)), and the duty to honour Global Privacy Control is on businesses that sell or share it ([CCPA regulations](https://cppa.ca.gov/regulations/pdf/ccpa_regs_coic.pdf), section 7025). stellytics does neither | Inform visitors in the privacy policy, if the law applies to the business |

**Any jurisdiction not in the table was not checked.** A site with visitors there must not assume that opt-in is unnecessary.

### 8.3 What this means in practice

- **A site with visitors across Europe** should load the script only after opt-in, at least for visitors outside France. Nothing is sent before the script loads, so adding the tag after the choice is enough. The choice takes effect on the next page load if the script is already running.
- **stellytics has no consent mode, opt-out or Global Privacy Control support.** The site provides the notice and the choice. An opt-out in the script is what the United Kingdom and Switzerland rows are missing; it would not change the answer for Germany.
- **The weakest point of the French position** is that SCF operators also see each project's totals (section 5), while the exemption is for measurement done on the site's behalf alone. The position relies on those totals holding no personal data.
- **The EU rules may change.** The Commission proposed in 2025 to exempt a site's own audience measurement from consent, and the Council agreed a negotiating position on 21 October 2026 that keeps that exemption; the Parliament had not adopted its own ([secondary source](https://lawandtechnology.eu/en/digital-omnibus-council-mandate-personal-data-cookies-incidents/)). Nothing changes until it is law.

### 8.4 Transfers

The code sends no visitor data outside the operator's server: the gateway talks only to the internal Umami, and Umami's telemetry is off (`DISABLE_TELEMETRY` in `infra/compose/prod.yaml`). Where the server is matters too. The proof of concept runs in Brazil, so a European site using it would send its visitors' data outside the EU. The Commission recognised Brazil's protection as adequate on 26 January 2026 ([Implementing Decision (EU) 2026/179](https://eur-lex.europa.eu/eli/dec_impl/2026/179/oj/eng)), so this transfer needs no extra safeguard, but the site must tell its visitors about it. Production moves to an EU region in Tranche 1 (section 6).

## 9. Positions taken and what is still open

**Settled in this document:**

| Question | Position | Section |
|---|---|---|
| Are individual events personal data? | Yes, for the 7 days they exist | 7.1 |
| Are the counts personal data? | No, with the limits stated | 7.1 |
| How is a visitor's erasure request answered? | Four steps, within one month | 7.3 |
| Where is opt-in needed? | Germany and, by default, the rest of the EU/EEA except France. The United Kingdom and Switzerland, unless the site offers an opt-out | 8.2 |
| How long is data kept? | 7 days for events, 25 months for counts | 6 |

**Open, and who closes it:**

| Item | Who | When |
|---|---|---|
| Name the legal entity that operates the instance | Operator | Before the first real project |
| Data processing agreement with each project, covering what the SCF sees | Operator and SCF | Before the first real project |
| List of sub-processors: server, backup storage and, if used, email and monitoring | Operator | Before the first real project |
| Move production to an EU region | Operator | Tranche 1 |
| Write the data incident notification procedure ([`runbooks/vulnerabilities.md`](runbooks/vulnerabilities.md)) | Operator | Before the first real project |
| Privacy notice of the portal | Operator | Before the portal has accounts again |
| Read the UK Act and the ICO guidance, known here only from secondary sources | Maintainers | Before a project with UK visitors relies on section 8.2 |
| Decide whether the script gets an opt-out | Maintainers | Before telling UK or Swiss sites that the script works without opt-in |
| Review sections 8 and 9 when the law or the collected data changes | Maintainers | At each change |

A lawyer's review of these positions is still advisable before production. It is not a step each project has to repeat: a project that keeps to the configuration in section 8.1 can start from the table in section 8.2.

## 10. Files checked

`services/ingest-web/internal/clientip/clientip.go`, `services/ingest-web/internal/relay/relay.go`, `services/ingest-web/internal/fingerprint/fingerprint.go`, `services/ingest-web/handler.go`, `services/ingest-web/main.go` (logs), `services/ingest-web/e2e/privacy_test.go` (read the header and the IP test), `packages/tracker/src/tracker.ts`, `apps/portal/src/lib/auth.ts`, `apps/portal/src/lib/mail.ts`, `apps/portal/src/lib/db/schema.ts`, `apps/portal/src/lib/data/operator/tenants.ts`, `apps/portal/src/lib/data/erasure.ts`, `apps/portal/scripts/operator.mjs`, `infra/caddy/Caddyfile`, `infra/compose/prod.yaml` (list of services), `docs/decisions.md#0004-hosting-and-backup`, `docs/umami.md`, `docs/specs/e5-api-pipeline.md` and `docs/specs/e2-tenants-and-access-control.md` (passages on retention and removal). On 17 November 2026 (#154): the Umami 3.4.1 source code (`src/app/api/send/route.ts`, `src/lib/crypto.ts`, `src/queries/sql/sessions/createSession.ts`, tag `v3.4.1`) for the `session_id` derivation, and the schema of the `umami` database (tables `session` and `website_event`, checked on a database of that version). On 14 December 2026: `src/lib/detect.ts`, `scripts/build-geo.js`, `prisma/schema.prisma` (model `Session`) and the `createSession` call in `src/app/api/send/route.ts`, tag `v3.4.1`, for geolocation and what the session stores; and `getSalt` in `src/lib/crypto.ts`, the `payload.id` schema in `src/app/api/send/route.ts` and `src/lib/api-key.ts` for decision 0018.

**Not read or tested:** the Umami code beyond the `session_id` derivation and the geolocation path (how it stores the other event fields), the `0002` and `0005` migrations in SQL (only the summaries in the specs), the full code of the collector and the exporter, real execution logs, the real SMTP and monitoring configuration.
