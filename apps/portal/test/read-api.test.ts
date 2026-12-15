// SCF read keys and read API (#48, ADR 0006) against the DATABASE_URL
// Postgres and a fake Umami. The isolation cases (tenant, ingestion,
// collector) live in isolation.test.ts.
import { randomUUID } from "node:crypto";
import { desc, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperatorContext } from "@/lib/access";
import {
  createReadKey,
  listReadKeys,
  MAX_ACTIVE_READ_KEYS,
  ReadKeyError,
  revokeReadKey,
} from "@/lib/data/operator/api-keys";
import { sql, db } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { auditLog, operatorApiKey, site, tenant, user } from "@/lib/db/schema";
import { generateIngestKey } from "@/lib/ingest-key";
import { generateReadKey, hashReadKey, READ_KEY_PATTERN } from "@/lib/read-key";
import { env, READ_API_DEFAULT_LIMIT } from "@/lib/env";
import { resetRateLimits, takeToken } from "@/lib/rate-limit";
import { truncatedClientIp } from "@/lib/client-ip";
import { lookupLimitPerIp, PAGE_DEFAULT, PAGE_MAX } from "@/lib/read-api";
import { GET as getApi } from "@/app/api/v1/api/route";
import { GET as getProjects } from "@/app/api/v1/projects/route";
import { GET as getWeb } from "@/app/api/v1/web/route";
import { startFakeUmami, type FakeUmami } from "./fake-umami";

// The secret is everything after `nrk_<prefix>_`. It is base64url and may contain `_`,
// so splitting the key on `_` and taking the third piece gives a short fragment
// that shows up in any JSON and makes the test flaky.
function secretOf(key: string): string {
  return key.slice(key.indexOf("_", "nrk_".length) + 1);
}

const DOMAIN = "@read-api-test.stellytics.invalid";
const SLUG = "read-api-test-";

let umami: FakeUmami;
let operatorId: string;
let op: OperatorContext;
let activeTenantId: string;
let removedTenantId: string;

const call = (route: typeof getWeb, path: string, key?: string, header?: string, extra: Record<string, string> = {}) =>
  route(
    new Request(`http://portal.test${path}`, {
      headers: { ...(key || header ? { authorization: header ?? `Bearer ${key}` } : {}), ...extra },
    }),
  );

async function newKey(name = "test") {
  return createReadKey(op, { name });
}

async function cleanup() {
  const keys = (await db.select({ id: user.id }).from(user).where(like(user.email, `%${DOMAIN}`))).map((u) => u.id);
  if (keys.length > 0) await db.delete(operatorApiKey).where(inArray(operatorApiKey.createdBy, keys));
  const ids = (await db.select({ id: tenant.id }).from(tenant).where(like(tenant.slug, `${SLUG}%`))).map((t) => t.id);
  if (ids.length > 0) {
    await db.delete(site).where(inArray(site.tenantId, ids));
    await db.delete(tenant).where(inArray(tenant.id, ids));
  }
  await db.delete(user).where(like(user.email, `%${DOMAIN}`));
}

beforeAll(async () => {
  await runMigrations();
  await cleanup();
  umami = await startFakeUmami(process.env.UMAMI_API_KEY!);
  process.env.UMAMI_URL = umami.url;
  operatorId = randomUUID();
  await db.insert(user).values({ id: operatorId, name: "Op", email: `${operatorId}${DOMAIN}`, role: "operator" });
  op = { userId: operatorId } as OperatorContext;
  const [a] = await db.insert(tenant).values({ name: "Active Project", slug: `${SLUG}active` }).returning();
  const [r] = await db
    .insert(tenant)
    .values({ name: "Removed Project", slug: `${SLUG}removed`, status: "removed" })
    .returning();
  activeTenantId = a!.id;
  removedTenantId = r!.id;
  for (const t of [a!, r!]) {
    const umamiWebsiteId = randomUUID();
    umami.websites.set(umamiWebsiteId, { id: umamiWebsiteId, name: t.slug, domain: `${t.slug}.example` });
    await db.insert(site).values({ tenantId: t.id, name: t.slug, domain: `${t.slug}.example`, umamiWebsiteId });
  }
});

beforeEach(() => {
  delete process.env.READ_API_LIMIT;
  resetRateLimits();
  umami.requests.length = 0;
});

afterAll(async () => {
  await cleanup();
  await umami.close();
  await sql.end();
});

describe("key format", () => {
  it("is nrk_<prefix>_<secret> and never looks like an ingest key", () => {
    const { key, prefix, keyHash } = generateReadKey();
    expect(key).toMatch(READ_KEY_PATTERN);
    expect(key.startsWith(`nrk_${prefix}_`)).toBe(true);
    expect(keyHash).toEqual(hashReadKey(key));
    expect(generateIngestKey().key).not.toMatch(READ_KEY_PATTERN);
    expect(key).not.toMatch(/^ntf_/);
  });
});

describe("generate, list and revoke", () => {
  it("stores only the hash, lists without the secret and writes to the audit_log", async () => {
    const created = await newKey("Grafana");
    expect(created.key).toMatch(READ_KEY_PATTERN);
    expect(created.summary).toMatchObject({ name: "Grafana", createdByMe: true, revokedAt: null, lastUsedOn: null });

    const [row] = await db.select().from(operatorApiKey).where(eq(operatorApiKey.id, created.summary.id));
    expect(row!.keyHash).toEqual(hashReadKey(created.key));
    // The full key is in no text column of the table or of the audit_log.
    const secret = secretOf(created.key);
    const dump = JSON.stringify([
      row,
      await db.select().from(auditLog).where(eq(auditLog.actorUserId, operatorId)),
    ]);
    expect(dump).not.toContain(secret);
    expect(JSON.stringify(await listReadKeys(op))).not.toContain(secret);

    const [audit] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "operator_api_key.created"))
      .orderBy(desc(auditLog.at))
      .limit(1);
    expect(audit).toMatchObject({ actorUserId: operatorId, tenantId: null });
    expect(audit!.details).toMatchObject({ keyId: created.summary.id, prefix: created.summary.prefix });
  });

  it("validates the name", async () => {
    await expect(createReadKey(op, { name: "   " })).rejects.toBeInstanceOf(ReadKeyError);
    await expect(createReadKey(op, { name: "x".repeat(101) })).rejects.toMatchObject({ code: "invalid_name" });
  });

  it("revokes once, handles repetition and an unknown ID, and audits", async () => {
    const { summary } = await newKey("to-revoke");
    expect(await revokeReadKey(op, summary.id)).toBe(true);
    expect(await revokeReadKey(op, summary.id)).toBe(false);
    expect(await revokeReadKey(op, randomUUID())).toBeNull();
    expect(await revokeReadKey(op, "not-a-uuid")).toBeNull();
    const [audit] = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "operator_api_key.revoked"))
      .orderBy(desc(auditLog.at))
      .limit(1);
    expect(audit!.details).toMatchObject({ keyId: summary.id });
    expect((await listReadKeys(op)).find((k) => k.id === summary.id)?.revokedAt).not.toBeNull();
  });

  it("limits the active keys", async () => {
    await db.update(operatorApiKey).set({ revokedAt: new Date() });
    for (let i = 0; i < MAX_ACTIVE_READ_KEYS; i++) await newKey(`k${i}`);
    await expect(newKey("one-more")).rejects.toMatchObject({ code: "key_limit" });
    await db.update(operatorApiKey).set({ revokedAt: new Date() });
  });
});

describe("API authentication", () => {
  async function snapshot(res: Response) {
    return { status: res.status, body: await res.text(), headers: [...res.headers].sort() };
  }

  it("every refusal has identical status, body and headers, with no hint of the reason", async () => {
    const good = await newKey("good");
    const revoked = await newKey("revoked-401");
    await revokeReadKey(op, revoked.summary.id);
    const exId = randomUUID();
    await db.insert(user).values({ id: exId, name: "Ex", email: `${exId}${DOMAIN}`, role: "operator" });
    const ex = await createReadKey({ userId: exId } as OperatorContext, { name: "ex" });
    await sql`UPDATE "user" SET role = 'tenant' WHERE id = ${exId}`;
    const wrongSecret = `${good.key.slice(0, -1)}${good.key.endsWith("A") ? "B" : "A"}`;

    const attempts: [string, string | undefined, string | undefined][] = [
      ["no header", undefined, undefined],
      ["wrong scheme", undefined, "Basic abc"],
      ["bearer without a key", undefined, "Bearer "],
      ["wrong format", "nrk_ABCDEFGH_x", undefined],
      ["ingest key", `ntf_abcdefgh_${"A".repeat(43)}`, undefined],
      ["unknown prefix", `nrk_zzzzzzzz_${"A".repeat(43)}`, undefined],
      ["wrong secret", wrongSecret, undefined],
      ["revoked key", revoked.key, undefined],
      ["ex-operator", ex.key, undefined],
    ];
    const results = [];
    for (const [name, key, header] of attempts) {
      const res = await call(getProjects, "/api/v1/projects", key, header);
      expect(res.status, name).toBe(401);
      expect(res.headers.get("www-authenticate"), name).toMatch(/^Bearer/);
      expect(res.headers.get("cache-control"), name).toBe("no-store");
      results.push(await snapshot(res));
    }
    expect(JSON.parse(results[0]!.body)).toEqual({
      error: { code: "unauthorized", message: "Missing or invalid API key." },
    });
    for (const r of results) expect(r).toEqual(results[0]);
    await sql`UPDATE "user" SET role = 'operator' WHERE id = ${exId}`;
  });

  it("accepts the Bearer scheme case-insensitively (RFC 7235)", async () => {
    const { key } = await newKey("case");
    for (const scheme of ["bearer", "BEARER", "BeArEr"]) {
      expect((await call(getProjects, "/api/v1/projects", undefined, `${scheme} ${key}`)).status, scheme).toBe(200);
    }
  });

  it("a failure to record the last use does not bring down a valid key and does not leak the key", async () => {
    const { key, summary } = await newKey("write-fails");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const update = vi.spyOn(db, "update").mockImplementationOnce(() => {
      throw new Error(`failure with ${key}`);
    });
    const res = await call(getProjects, "/api/v1/projects", key);
    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("Failed to record the last use of the read key", "Error");
    expect(JSON.stringify(spy.mock.calls)).not.toContain(secretOf(key));
    expect((await listReadKeys(op)).find((k) => k.id === summary.id)?.lastUsedOn).toBeNull();
    update.mockRestore();
    spy.mockRestore();
  });

  it("wrong secret with the right prefix: 401", async () => {
    const { key } = await newKey();
    const wrong = `${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`;
    expect((await call(getProjects, "/api/v1/projects", wrong)).status).toBe(401);
    expect((await call(getProjects, "/api/v1/projects", key)).status).toBe(200);
  });

  it("a revoked key fails and so does the key of someone who is no longer an operator", async () => {
    const { key, summary } = await newKey("revoked");
    expect((await call(getProjects, "/api/v1/projects", key)).status).toBe(200);
    await revokeReadKey(op, summary.id);
    expect((await call(getProjects, "/api/v1/projects", key)).status).toBe(401);

    const other = randomUUID();
    await db.insert(user).values({ id: other, name: "Op2", email: `${other}${DOMAIN}`, role: "operator" });
    const second = await createReadKey({ userId: other } as OperatorContext, { name: "second" });
    expect((await call(getProjects, "/api/v1/projects", second.key)).status).toBe(200);
    await sql`UPDATE "user" SET role = 'tenant' WHERE id = ${other}`;
    expect((await call(getProjects, "/api/v1/projects", second.key)).status).toBe(401);
    await sql`UPDATE "user" SET role = 'operator' WHERE id = ${other}`;
    expect((await call(getProjects, "/api/v1/projects", second.key)).status).toBe(200);
  });

  it("records the last use at most once a day", async () => {
    const { key, summary } = await newKey("used");
    await call(getProjects, "/api/v1/projects", key);
    const today = new Date().toISOString().slice(0, 10);
    expect((await listReadKeys(op)).find((k) => k.id === summary.id)?.lastUsedOn).toBe(today);
  });

  it("does not write the key to the log on error", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { key } = await newKey("log");
    await call(getProjects, "/api/v1/projects", key);
    await call(getProjects, "/api/v1/projects", `${key}x`);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(secretOf(key));
    spy.mockRestore();
  });
});

describe("request limit", () => {
  it("returns 429 with Retry-After after the limit, per key", async () => {
    process.env.READ_API_LIMIT = "5";
    const a = await newKey("a");
    const b = await newKey("b");
    for (let i = 0; i < 5; i++) {
      expect((await call(getProjects, "/api/v1/projects", a.key)).status).toBe(200);
    }
    const limited = await call(getProjects, "/api/v1/projects", a.key);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another key is not affected.
    expect((await call(getProjects, "/api/v1/projects", b.key)).status).toBe(200);
  });

  it("READ_API_LIMIT sets the limit; empty or invalid values keep the default", () => {
    expect(READ_API_DEFAULT_LIMIT).toBe(300);
    expect(env.readApiLimit).toBe(300);
    for (const raw of ["", " ", "0", "-5", "1.5", "abc", "1e3"]) {
      process.env.READ_API_LIMIT = raw;
      expect(env.readApiLimit, raw).toBe(300);
    }
    process.env.READ_API_LIMIT = " 1000 ";
    expect(env.readApiLimit).toBe(1000);
  });

  it("one client can use its whole key: the per-IP limit is above the per-key one", () => {
    expect(lookupLimitPerIp()).toBeGreaterThan(env.readApiLimit);
    process.env.READ_API_LIMIT = "1000";
    expect(lookupLimitPerIp()).toBeGreaterThan(1000);
  });

  it("the window reopens after one minute", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(takeToken("w", t0, 3).ok).toBe(true);
    expect(takeToken("w", t0 + 1000, 3)).toMatchObject({ ok: false });
    expect(takeToken("w", t0 + 60_000, 3).ok).toBe(true);
  });
});

describe("per-IP limit before the lookup", () => {
  const withIp = (ip: string, key: string) => call(getProjects, "/api/v1/projects", key, undefined, { "x-forwarded-for": ip });
  const unknown = `nrk_zzzzzzzz_${"A".repeat(43)}`;

  it("after the limit, key guesses get 429 without querying the database; another IP carries on", async () => {
    process.env.READ_API_LIMIT = "5";
    const limit = lookupLimitPerIp();
    const select = vi.spyOn(db, "select");
    for (let i = 0; i < limit; i++) expect((await withIp("203.0.113.7", unknown)).status).toBe(401);
    expect(select).toHaveBeenCalledTimes(limit);
    const limited = await withIp("203.0.113.7", unknown);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(select).toHaveBeenCalledTimes(limit);
    // The same /24 counts together; another IP does not.
    expect((await withIp("203.0.113.200", unknown)).status).toBe(429);
    expect((await withIp("198.51.100.9", unknown)).status).toBe(401);
    select.mockRestore();
  });

  it("a header without the key format does not use up the limit or touch the database", async () => {
    process.env.READ_API_LIMIT = "5";
    const select = vi.spyOn(db, "select");
    for (let i = 0; i < lookupLimitPerIp() + 5; i++) {
      expect((await call(getProjects, "/api/v1/projects", "garbage", undefined, { "x-forwarded-for": "192.0.2.1" })).status).toBe(401);
    }
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();
  });

  it("the last X-Forwarded-For entry counts (Caddy's), not the one the client writes", () => {
    expect(truncatedClientIp("1.2.3.4, 203.0.113.7")).toBe("203.0.113.0");
    expect(truncatedClientIp("203.0.113.7")).toBe("203.0.113.0");
    expect(truncatedClientIp("2001:db8:abcd:12:1:2:3:4")).toBe("2001:db8:abcd::/48");
    expect(truncatedClientIp("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(truncatedClientIp("not an ip")).toBe("unknown");
    expect(truncatedClientIp(null)).toBe("unknown");
  });
});

describe("responses", () => {
  it("/projects lists only active projects, without the Umami ID or personal data", async () => {
    const { key } = await newKey();
    const res = await call(getProjects, `/api/v1/projects?limit=${PAGE_MAX}`, key);
    const body = (await res.json()) as { projects: { id: string; name: string; slug: string }[] };
    expect(body.projects.find((p) => p.id === activeTenantId)).toMatchObject({
      name: "Active Project",
      websites: 1,
      apiServices: 0,
    });
    expect(body.projects.find((p) => p.id === removedTenantId)).toBeUndefined();
    const text = JSON.stringify(body);
    expect(text).not.toContain("@");
    for (const id of umami.websites.keys()) expect(text).not.toContain(id);
  });

  it("/web brings the dashboard totals and leaves a removed project out, without calling it in Umami", async () => {
    const { key } = await newKey();
    const res = await call(getWeb, `/api/v1/web?period=30d&limit=${PAGE_MAX}`, key);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      period: { key: string };
      projects: { id: string; totals: { pageviews: number } | null }[];
    };
    expect(body.period.key).toBe("30d");
    expect(body.projects.find((p) => p.id === activeTenantId)?.totals).toMatchObject({ pageviews: 7 });
    expect(body.projects.find((p) => p.id === removedTenantId)).toBeUndefined();
    const removedWebsite = [...umami.websites.values()].find((w) => w.name === `${SLUG}removed`)!;
    expect(umami.requests.some((r) => r.path.includes(removedWebsite.id))).toBe(false);
  });

  it("/api brings volume and latency of the active projects", async () => {
    const { key } = await newKey();
    const res = await call(getApi, `/api/v1/api?limit=${PAGE_MAX}`, key);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { period: { key: string }; projects: { id: string; totals: { requests: number } }[] };
    expect(body.period.key).toBe("7d");
    expect(body.projects.find((p) => p.id === activeTenantId)?.totals).toMatchObject({ requests: 0, p95: null });
    expect(body.projects.find((p) => p.id === removedTenantId)).toBeUndefined();
  });

  it("24 months and all time are readable; all time has no previous period", async () => {
    const { key } = await newKey();
    type Body = { period: { key: string; startAt: string }; projects: { id: string; totals: object | null; previous: object | null }[] };
    const read = async (period: string) =>
      (await (await call(getWeb, `/api/v1/web?period=${period}&limit=${PAGE_MAX}`, key)).json()) as Body;
    const own = (body: Body) => body.projects.find((p) => p.id === activeTenantId)!;
    const all = await read("all");
    expect(all.period.key).toBe("all");
    expect(Date.parse(all.period.startAt)).toBeLessThanOrEqual(Date.now());
    expect(own(all).totals).not.toBeNull();
    expect(own(all).previous).toBeNull();
    expect(own(await read("24m")).previous).not.toBeNull();
    expect((await call(getApi, "/api/v1/api?period=all", key)).status).toBe(200);
  });

  it("unknown period: 400, and nothing reaches Umami", async () => {
    const { key } = await newKey();
    const res = await call(getWeb, "/api/v1/web?period=1y", key);
    expect(res.status).toBe(400);
    expect(umami.requests).toEqual([]);
  });

  it("Umami failure on one site: the project comes with null totals", async () => {
    const { key } = await newKey();
    umami.down = true;
    try {
      const body = (await (await call(getWeb, `/api/v1/web?limit=${PAGE_MAX}`, key)).json()) as {
        unavailable: number;
        projects: { id: string; totals: unknown }[];
      };
      expect(body.unavailable).toBeGreaterThan(0);
      expect(body.projects.find((p) => p.id === activeTenantId)?.totals).toBeNull();
    } finally {
      umami.down = false;
    }
  });
});

describe("project filter and pagination (#199)", () => {
  type Body = { projects: { id: string; slug: string }[]; nextCursor: string | null; error?: { code: string } };
  const ENDPOINTS = [
    ["/api/v1/projects", getProjects],
    ["/api/v1/web", getWeb],
    ["/api/v1/api", getApi],
  ] as const;
  const FILTERED = ENDPOINTS.slice(1);
  // Names in the opposite order of the slugs: the pages follow the slug.
  const PAGED = ["p1", "p2", "p3", "p4", "p5"].map((s) => `${SLUG}${s}`);
  const websiteOf = new Map<string, string>();
  let key: string;

  beforeAll(async () => {
    key = (await newKey("pages")).key;
    for (const [i, slug] of PAGED.entries()) {
      const [t] = await db.insert(tenant).values({ name: `Paged ${9 - i}`, slug }).returning();
      const umamiWebsiteId = randomUUID();
      websiteOf.set(slug, umamiWebsiteId);
      umami.websites.set(umamiWebsiteId, { id: umamiWebsiteId, name: slug, domain: `${slug}.example` });
      await db.insert(site).values({ tenantId: t!.id, name: slug, domain: `${slug}.example`, umamiWebsiteId });
    }
    await db.insert(tenant).values({ name: "Pending", slug: `${SLUG}pending`, status: "pending" });
  });

  async function get(route: typeof getWeb, path: string, params: [string, string][] = []) {
    const res = await call(route, `${path}?${new URLSearchParams(params)}`, key);
    return { status: res.status, body: (await res.json()) as Body };
  }
  const filter = (...slugs: string[]) => slugs.map((s): [string, string] => ["project", s]);

  it("one slug and several slugs bring only those projects, and only their sites reach Umami", async () => {
    for (const [path, route] of FILTERED) {
      const one = await get(route, path, filter(PAGED[2]!));
      expect(one.body.projects.map((p) => p.slug), path).toEqual([PAGED[2]]);
      expect(one.body.nextCursor, path).toBeNull();
      // Repeated slugs count once.
      const several = await get(route, path, filter(PAGED[3]!, PAGED[0]!, PAGED[3]!));
      expect(several.body.projects.map((p) => p.slug), path).toEqual([PAGED[0], PAGED[3]]);
    }
    const called = (slug: string) => umami.requests.some((r) => r.path.includes(websiteOf.get(slug)!));
    expect(PAGED.map(called)).toEqual([true, false, true, true, false]);
  });

  it("an unknown, removed or pending slug gets the same 400, even next to a valid one", async () => {
    for (const [path, route] of FILTERED) {
      const answers = [];
      for (const slug of [`${SLUG}nothing`, `${SLUG}removed`, `${SLUG}pending`, "", "a\0b", "' OR 1=1 --"]) {
        answers.push(await get(route, path, filter(slug)), await get(route, path, filter(PAGED[0]!, slug)));
      }
      for (const a of answers) expect(a, path).toEqual(answers[0]);
      expect(answers[0]).toMatchObject({ status: 400, body: { error: { code: "invalid_project" } } });
    }
    expect(umami.requests).toEqual([]);
  });

  it("walking the pages returns every active project exactly once, ordered by slug", async () => {
    const active = (await db.select({ slug: tenant.slug }).from(tenant).where(eq(tenant.status, "active"))).map((t) => t.slug);
    for (const [path, route] of ENDPOINTS) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const params: [string, string][] = [["limit", "2"], ...(cursor ? [["cursor", cursor] as [string, string]] : [])];
        const { status, body }: { status: number; body: Body } = await get(route, path, params);
        expect(status).toBe(200);
        expect(body.projects.length).toBe(Math.min(2, active.length - seen.length));
        seen.push(...body.projects.map((p) => p.slug));
        cursor = body.nextCursor;
      } while (cursor);
      expect(seen, path).toEqual([...active].sort());
    }
  });

  it("pages combine with the filter, and a page reads only its own sites", async () => {
    const first = await get(getWeb, "/api/v1/web", [...filter(...PAGED), ["limit", "3"]]);
    expect(first.body.projects.map((p) => p.slug)).toEqual(PAGED.slice(0, 3));
    expect(umami.requests.some((r) => r.path.includes(websiteOf.get(PAGED[3]!)!))).toBe(false);
    const second = await get(getWeb, "/api/v1/web", [...filter(...PAGED), ["limit", "3"], ["cursor", first.body.nextCursor!]]);
    expect(second.body.projects.map((p) => p.slug)).toEqual(PAGED.slice(3));
    expect(second.body.nextCursor).toBeNull();
    // A last page that is exactly full has no next one.
    const full = await get(getWeb, "/api/v1/web", [...filter(...PAGED), ["limit", "5"]]);
    expect(full.body.nextCursor).toBeNull();
  });

  it("the cursor still works after its project is removed", async () => {
    const first = await get(getApi, "/api/v1/api", [...filter(...PAGED), ["limit", "2"]]);
    await db.update(tenant).set({ status: "removed" }).where(eq(tenant.slug, PAGED[1]!));
    try {
      const rest = filter(PAGED[0]!, ...PAGED.slice(2));
      const next = await get(getApi, "/api/v1/api", [...rest, ["cursor", first.body.nextCursor!]]);
      expect(next.body.projects.map((p) => p.slug)).toEqual(PAGED.slice(2));
    } finally {
      await db.update(tenant).set({ status: "active" }).where(eq(tenant.slug, PAGED[1]!));
    }
  });

  it("an invalid limit or cursor gets 400 on the three endpoints", async () => {
    expect(PAGE_DEFAULT).toBeLessThanOrEqual(PAGE_MAX);
    for (const [path, route] of ENDPOINTS) {
      for (const limit of ["0", "-1", "1.5", "abc", "", String(PAGE_MAX + 1), "9".repeat(30)]) {
        const res = await get(route, path, [["limit", limit]]);
        expect(res, `${path} ${limit}`).toMatchObject({ status: 400, body: { error: { code: "invalid_limit" } } });
      }
      for (const cursor of ["", "!!", "a", Buffer.from("a\0b").toString("base64url")]) {
        const res = await get(route, path, [["cursor", cursor]]);
        expect(res, `${path} ${cursor}`).toMatchObject({ status: 400, body: { error: { code: "invalid_cursor" } } });
      }
    }
    expect(umami.requests).toEqual([]);
  });
});
