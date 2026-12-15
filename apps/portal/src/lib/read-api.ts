import "server-only";
import { authenticateReadKey, type OperatorKeyContext } from "./access";
import { operatorPeriod } from "./data/operator/history";
import { listProjectPage, type ProjectPage, type ProjectPageQuery } from "./data/operator/projects";
import { env } from "./env";
import { parsePeriodKey, PERIODS, type Period, type PeriodKey } from "./period";
import { truncatedClientIp } from "./client-ip";
import { takeToken } from "./rate-limit";
import { readKeyFromHeader } from "./read-key";

// Base of the SCF read API routes (#48, ADR 0006): key authentication, per-key
// limit and uncached JSON responses. Errors do not say why the key was
// rejected.

const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return Response.json(body, { status: init.status ?? 200, headers: { ...HEADERS, ...init.headers } });
}

export function error(status: number, code: string, message: string, headers: Record<string, string> = {}) {
  return json({ error: { code, message } }, { status, headers });
}

// `?period=` accepts the dashboard's keys (PERIODS); without the
// parameter the dashboard default applies. An unknown value is an error, not the default.
function periodKeyOf(url: URL): PeriodKey | null {
  const raw = url.searchParams.get("period");
  if (raw === null) return parsePeriodKey(undefined);
  return Object.hasOwn(PERIODS, raw) ? parsePeriodKey(raw) : null;
}

// Pagination of the three endpoints (#199).
export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 500;

// The cursor is the slug of the last project returned. Clients must treat it
// as opaque, so the encoding can change.
function encodeCursor(slug: string): string {
  return Buffer.from(slug, "utf8").toString("base64url");
}

function decodeCursor(raw: string): string | null {
  const slug = Buffer.from(raw, "base64url").toString("utf8");
  // Only what encodeCursor produces: Buffer ignores invalid characters, and
  // Postgres rejects a NUL in text.
  return slug !== "" && !slug.includes("\0") && encodeCursor(slug) === raw ? slug : null;
}

const INVALID_PROJECT = () =>
  error(400, "invalid_project", "project must be the slug of an active project, as listed in /api/v1/projects.");

// Page and filter of the URL, or the 400 response.
function pageQueryOf(url: URL, projectFilter: boolean): ProjectPageQuery | Response {
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? PAGE_DEFAULT : /^\d{1,9}$/.test(rawLimit) ? Number(rawLimit) : 0;
  if (limit < 1 || limit > PAGE_MAX) {
    return error(400, "invalid_limit", `limit must be an integer from 1 to ${PAGE_MAX}.`);
  }
  const rawCursor = url.searchParams.get("cursor");
  const after = rawCursor === null ? null : decodeCursor(rawCursor);
  if (rawCursor !== null && after === null) {
    return error(400, "invalid_cursor", "cursor must be the nextCursor of a previous response.");
  }
  const slugs = projectFilter ? url.searchParams.getAll("project") : [];
  if (slugs.some((s) => s.includes("\0"))) return INVALID_PROJECT();
  return { slugs: slugs.length > 0 ? slugs : null, after, limit };
}

// Database lookups per minute and per truncated IP, before knowing whether the
// key is valid. Twice the per-key limit, so that one client can use its whole
// key and there is slack for others behind the same IP.
export function lookupLimitPerIp(): number {
  return 2 * env.readApiLimit;
}

const UNAUTHORIZED = () =>
  error(401, "unauthorized", "Missing or invalid API key.", { "WWW-Authenticate": 'Bearer realm="stellytics"' });

export async function handleRead(
  request: Request,
  // Whether the endpoint accepts `project=<slug>`.
  { projectFilter }: { projectFilter: boolean },
  // The body of the response, without `nextCursor`.
  handler: (ctx: OperatorKeyContext, period: Period, projects: ProjectPage["projects"]) => Promise<object>,
): Promise<Response> {
  const authorization = request.headers.get("authorization");
  // Header without the key format: 401 without touching the database or the limit.
  if (!readKeyFromHeader(authorization)) return UNAUTHORIZED();
  // Per-IP limit BEFORE the lookup, so key guesses do not cost an unthrottled
  // join per request.
  const ip = takeToken(`ip:${truncatedClientIp(request.headers.get("x-forwarded-for"))}`, Date.now(), lookupLimitPerIp());
  if (!ip.ok) {
    return error(429, "rate_limited", "Too many requests. Try again later.", {
      "Retry-After": String(ip.retryAfterSeconds),
    });
  }
  const ctx = await authenticateReadKey(authorization);
  if (!ctx) return UNAUTHORIZED();
  const rate = takeToken(`key:${ctx.keyId}`, Date.now(), env.readApiLimit);
  if (!rate.ok) {
    return error(429, "rate_limited", "Too many requests. Try again later.", {
      "Retry-After": String(rate.retryAfterSeconds),
    });
  }
  const url = new URL(request.url);
  const periodKey = periodKeyOf(url);
  if (!periodKey) {
    return error(400, "invalid_period", `period must be one of: ${Object.keys(PERIODS).join(", ")}.`);
  }
  const query = pageQueryOf(url, projectFilter);
  if (query instanceof Response) return query;
  try {
    const page = await listProjectPage(ctx, query);
    if (!page) return INVALID_PROJECT();
    const body = await handler(ctx, await operatorPeriod(ctx, periodKey), page.projects);
    return json({ ...body, nextCursor: page.last === null ? null : encodeCursor(page.last) });
  } catch (e) {
    // Only the error name: the log carries no key, URL or Umami detail.
    console.error("Read API failure", (e as Error).name);
    return error(500, "internal_error", "Something went wrong.");
  }
}

// The statistics in the order of the page. A project removed between the two
// reads has none and is left out.
export function inPageOrder<T extends { tenantId: string }>(page: ProjectPage["projects"], stats: T[]): T[] {
  const byId = new Map(stats.map((s) => [s.tenantId, s]));
  return page.flatMap((p) => byId.get(p.id) ?? []);
}

export function periodBody(period: Period) {
  return { key: period.key, startAt: period.startAt.toISOString(), endAt: period.endAt.toISOString() };
}
