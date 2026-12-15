# Umami: access and disabled features

Umami (v3.4.1, [ADR 0001](decisions.md#0001-base-tool)) runs **with no patch at all**: the official image, pinned by tag and digest, with the configuration described here. If a patch becomes necessary, it goes on this page, with the reason and how to reapply it on each new version.

## Internal network only (#62)

Umami publishes no port (`infra/compose/dev.yaml`). Only the portal and the `ingest-web` gateway talk to it, through `http://umami:3000` on the Compose network. If Umami's `/api/send` were reachable, anyone could send events directly, without going through the gateway's proof of JS execution, per-IP limit and IP truncation; and the administration interface would be exposed.

- **Compose:** the `umami` service has no `ports`. For development, `infra/compose/umami-port.yaml` publishes the port on `127.0.0.1:3001`; only CI and the developer's machine use that file.
- **Caddy (production, [#14](https://github.com/romulospl/stellytics/issues/14)):** it must not have a route to Umami. Only the gateway (`/e`, `/x`, `/c` and `/s/`), the portal and the OTLP routes are published (see [`infra/README.md`](../infra/README.md)).
- **Gateway:** it only answers `POST /e`, `POST /x`, `GET /c`, `GET /s/` and `GET /healthz`. It relays only `/api/send` to Umami, with the payload rebuilt; `/api/record` and Umami's other routes do not exist on it.

The CI `compose` job checks that the service publishes no port and that no port published by the environment answers `/api/send` or `/api/record` the way Umami would.

## Session recording and heatmaps disabled

In Umami 3.4.1, session recording (replays) and heatmaps are the same feature, the "recorder":

| Piece | Where |
|---|---|
| On/off switch | Per site: columns `website.recorder_enabled` (default `false`) and `website.replay_config` (JSON with `replayEnabled` and `heatmapEnabled`, default null). They change through `POST /api/websites/:id` with `replayConfig`. There is no environment variable. |
| Browser script | `recorder.js`, served by Umami itself |
| Recording route | `POST /api/record`, which requires the session token (`x-umami-cache`) returned by `/api/send` and answers `{"ok":false,"reason":"recorder_disabled"}` when the site does not have `recorder_enabled` |
| Tables | `session_replay`, `session_replay_saved` and `heatmap_event`, in the `umami` database |

They stay off for three independent reasons:

1. The portal creates sites with only `name` and `domain` (`apps/portal/src/lib/umami/provision.ts`) and never sends `replayConfig`, so every site ends up with `recorder_enabled = false`.
2. Neither `recorder.js` nor `/api/record` is reachable from outside: Umami is on the internal network only and the gateway does not relay those routes.
3. The project's own script (`packages/tracker`) records no interaction at all; it sends only page views.

The end-to-end test `TestRecorderRecordsNothing` (`services/ingest-web/e2e/recorder_test.go`, in the `compose` job) creates a site the way the portal does, sends real page views through the gateway, tries to record a replay and a heatmap through the gateway and directly on Umami, and checks that the three tables stay empty and that no site has `recorder_enabled` or `replay_config`.

When upgrading the Umami version, check whether these names (columns, route and tables) changed and adjust the test and this page.

## Session ID keyed by the gateway (decision 0018)

Umami 3.4.1 computes the session ID as `uuid5(hash(website_id, ip, user_agent, salt, distinct_id, hash(APP_SECRET)))`, where the salt is the hash of the start of the month, week or day, chosen by `SALT_ROTATION` (`getSalt` in `src/lib/crypto.ts`; default `month`). `distinct_id` is the `id` field of the event's payload, cut to 50 characters.

The gateway never relays the client's `id`. It fills the field itself with a visitor token keyed with a random key that lives only in its memory and changes every UTC day (`services/ingest-web/internal/dailykey`, [decision 0018](decisions.md#0018-daily-random-key-for-the-umami-session-id)). Two effects in the `umami` database:

- `session.session_id` can no longer be recomputed after the day ends, even with `APP_SECRET`, the IP and the User-Agent.
- `session.distinct_id` holds the token of the day (32 base64url characters) until the rollup job blanks it, after the day ends ("Event retention" below). While a visitor's erasure request could not be honoured, the tokens of past days are kept until a run honours it ([decision 0021](decisions.md#0021-erasure-asked-by-the-visitor-from-the-script)).

**`SALT_ROTATION=day`** is set on the `umami` service in both Compose files as a second layer: if the gateway's token were ever missing, the sessions would still be split per UTC day instead of per month. It does not replace the token: Umami's salt is the hash of a date, with nothing random in it, so on its own the session ID would stay recomputable with `APP_SECRET`.

The gateway also stops the page `title` from reaching Umami: no RFP metric uses it, and it is text the tenant's page defines.

No patch is involved. When upgrading Umami, check that `/api/send` still accepts `payload.id` and still mixes it into the session ID. The end-to-end test `TestVisitorTokenGroupsSession` (`services/ingest-web/e2e/visitor_token_test.go`, in the `compose` job) checks it on the real Umami: the token reaches `session.distinct_id`, one visitor keeps one session and another visitor gets a different one. `TestSendVisitorToken` (`services/ingest-web/internal/relay/relay_test.go`) covers the gateway side.

## Web aggregates and event retention (#154, #198)

Umami 3.4.1 **has no** event retention setting of its own (no environment variable erases old data). The rollup job (`services/rollup`) applies it on every run, after turning the closed days into aggregates ([decision 0019](decisions.md#0019-web-aggregates)), with the URL of the `umami` database:

| Variable | Default | What it does |
|---|---|---|
| `UMAMI_DATABASE_URL` | (none) | Turns the web part on; without it there are no aggregates and no pruning, the portal reads everything from Umami and the rest of the job runs as usual |
| `UMAMI_RETENTION_DAYS` | `7` | Whole UTC days of raw events kept before today (minimum 2, which the "last 24 hours" view needs); `0` turns pruning off |

**Compaction.** Five minutes after each UTC day ends, the job reads its events in one snapshot and writes `web_metric_day`, `web_metric_hour` and `web_metric_dimension` in the `stellytics` database, plus the day's row in `web_metric_compaction`, all in one transaction. It goes day by day without gaps, starting at the oldest event on the first run, so it also backfills what Umami already holds. A day with its marker is never computed again.

The SQL (`services/rollup/web.go`) repeats Umami 3.4.1's own queries on the `website_event`, `session` and `event_data` tables. `TestE2EWebParity` (CI `compose` job) compares the result with `/stats`, `/pageviews`, `/metrics` and `/event-data/values` on the real Umami; **when upgrading Umami, this test must pass before deploying**.

Before compacting, each run erases the sessions whose visitor asked for it from the script (`visitor_erasure_request`, decision 0021), so that an erased visit of the open day is in no count.

What the job erases, in this order, never past the first day not yet compacted:

1. **Events** in `website_event` older than the retention, with their rows in `event_data` and `revenue`.
2. **Sessions** in `session` of the same age that no longer back any event — the session of a visitor who keeps coming back stays, so that its recent events keep their browser, system and location.

The Umami 3.4.1 schema has no foreign keys between these tables, so the order is a choice, not a requirement; the run is idempotent. The tests `TestPruneUmami`, `TestCompactWeb` and `TestMaintainWeb` (`services/rollup`) check the behavior on temporary databases.

On the same run, the job also trims what each session stores beyond the RFP's metrics (decision 0018, `trimUmamiSessions`):

| Column | Why it goes | When |
|---|---|---|
| `region`, `city` | Umami geolocates the truncated IP down to the city with its bundled GeoLite2-City database; RFP 3.2 asks for country only, and the portal reads only `country` | Every run |
| `screen`, `language` | No dashboard reads them; the device class is its own column, filled when the session is created | Every run |
| `distinct_id` | The gateway's visitor token of the day, which means nothing once the day ends | Once the session's UTC day has ended; later only while a visitor's erasure request is waiting to be honoured (decision 0021) |

Umami writes these columns only when it creates the session (`insert ... on conflict do nothing`) and never reads them back to accept an event, so later events of the same visitor still land in the same session (checked on the local stack with Umami 3.4.1). What stays per session: browser, operating system, device class and country. The same test covers it.

The value of 7 days is recorded in `docs/privacy.md` (section 6), with the reasons in section 7. A failed web run is logged (`web run failed`) and, if it lasts two intervals, turns the `rollup` healthcheck red.

### Country database

The GeoLite2 City file in the image (`/app/geo`) also serves the web gateway, for `data-consent="auto"` ([decision 0022](decisions.md#0022-consent-asked-by-country)): the `geo-db` Compose service, on the same image, copies it to a volume on every `up`. When upgrading Umami, check that the file is still at that path.

### Shortening the retention on an existing install

Installs from before #198 have `UMAMI_RETENTION_DAYS=183` in `.env.production`, and `deploy.sh` keeps it. The raw events are the only copy until the aggregates exist, and deleting them cannot be undone, so:

1. Deploy with the value unchanged. The first run backfills every day Umami still holds; wait for `web days compacted` in `compose logs rollup`.
2. Compare every compacted day with the raw events. It changes nothing and exits with 1 if any day differs. Days with visits erased by `operator.sh erase-visitor` also differ, since the counts stay; `audit_log` shows when that was (`visitor.erased`):

   ```bash
   docker compose --env-file .env.production -f infra/compose/prod.yaml exec rollup /rollup -check-web
   ```

3. Compare the dashboards of one or two sites for 30 and 90 days with what they showed before the deploy. Days from before decision 0018 may show more visitors: Umami then used one session ID for the whole month, and the aggregates count visitors per day.
4. Set `UMAMI_RETENTION_DAYS=7` and run `deploy.sh` again.

Backups made before step 4 still hold the old raw events until they leave the backup window.
