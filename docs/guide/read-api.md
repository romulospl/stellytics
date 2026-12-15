# Read API

SCF operators can read the global metrics of every active project from other systems, such as spreadsheets, Grafana or reports.

## Authentication

Read keys are issued to SCF operators by whoever operates the instance. A key starts with `nrk_` and cannot be shown again.

```bash
curl -H "Authorization: Bearer nrk_<your-read-key>" "https://<portal>/api/v1/web?period=30d"
```

- The key only reads. It is valid while its creator is an operator.
- It is for servers only: there is no CORS, so never put it in browser code.

## Endpoints

| Endpoint | Returns |
|---|---|
| `GET /api/v1/projects` | Active projects, with their counts of sites and services |
| `GET /api/v1/web?period=&project=` | Page views, visitors, visits, bounces and time per project, with the previous period (`previous`) |
| `GET /api/v1/api?period=&project=` | Requests, 4xx, 5xx, p50 and p95 (in seconds) per project |

`period` is `24h`, `7d` (default), `30d`, `90d`, `12m`, `24m` or `all`, in UTC. `all` starts at the first month with data of any active project, shown in `period.startAt`, and its `previous` is `null`. An unknown value returns `400`.

The numbers are the same as the operator dashboards. Removed and pending projects are not listed.

## Filter by project

`/web` and `/api` accept `project=<slug>`, repeated for several projects. The slugs are the ones in `/projects`.

```bash
curl -H "Authorization: Bearer nrk_<your-read-key>" "https://<portal>/api/v1/web?project=my-dapp&project=my-wallet"
```

If any slug is not an active project, the whole request returns `400`.

## Pagination

The three endpoints return projects ordered by slug, in pages.

| Parameter | Value |
|---|---|
| `limit` | Projects per page, from 1 to 500. Default: 100 |
| `cursor` | The `nextCursor` of the previous response. Omit it for the first page |

Every response carries `nextCursor`. Repeat the request with it, keeping the other parameters, until it is `null`. Treat it as opaque: its format may change.

```bash
curl -H "Authorization: Bearer nrk_<your-read-key>" "https://<portal>/api/v1/web?period=30d&limit=50&cursor=<nextCursor>"
```

**With more than 100 active projects, a request without `limit` returns only the first page.**

## Limits and errors

- 300 requests per minute per key by default; whoever operates the instance can change it (`READ_API_LIMIT`). Above that, `429` with `Retry-After`.
- Requests from the same network (IPv4 /24 or IPv6 /48) share a limit of twice that number.
- Invalid parameters return `400` with the code `invalid_period`, `invalid_project`, `invalid_limit` or `invalid_cursor`.
- Any invalid, revoked or unknown key gets the same `401`, without saying why.
- If the web analytics engine does not answer, a project comes back with `null` totals and `unavailable` above zero, which counts the projects of that page.
