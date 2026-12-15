// Dashboards over the web aggregates (#198): closed days from the stellytics
// database and the open day from Umami (fake, with the 3.4.1 responses),
// against the DATABASE_URL Postgres. What services/rollup writes is tested there.
import { randomUUID } from "node:crypto";
import { inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DemoContext, OperatorContext, TenantContext } from "@/lib/access";
import { tenantPeriod } from "@/lib/data/history";
import { operatorPeriod } from "@/lib/data/operator/history";
import { readTenantWebAggregates } from "@/lib/data/web-metrics";
import { db, sql } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { site, tenant, webMetricCompaction, webMetricDay, webMetricDimension, webMetricHour } from "@/lib/db/schema";
import { resolvePeriod } from "@/lib/period";
import { compareProjects, getDemoWebOverview, getWebOverview } from "@/lib/umami/overview";
import { getSiteDashboard } from "@/lib/umami/stats";
import { DEFAULT_EVENT_VALUES, DEFAULT_METRICS, startFakeUmami, type FakeUmami } from "./fake-umami";

const SLUG = "web-aggregates-test-";
const NOW = new Date("2026-11-14T10:37:12.345Z");
const TODAY = Date.parse("2026-11-14T00:00:00Z");
const operator = { userId: "op" } as OperatorContext;

let umami: FakeUmami;

type Project = { ctx: TenantContext; tenantId: string; siteId: string; umamiWebsiteId: string };

async function createProject(): Promise<Project> {
  const [t] = await db.insert(tenant).values({ name: "Project", slug: `${SLUG}${randomUUID()}` }).returning();
  const umamiWebsiteId = randomUUID();
  umami.websites.set(umamiWebsiteId, { id: umamiWebsiteId, name: "Docs", domain: "docs.example" });
  const [s] = await db
    .insert(site)
    .values({ tenantId: t!.id, name: "Docs", domain: "docs.example", umamiWebsiteId })
    .returning();
  return { ctx: { tenantId: t!.id } as TenantContext, tenantId: t!.id, siteId: s!.id, umamiWebsiteId };
}

const keys = (p: Project) => ({ siteId: p.siteId, tenantId: p.tenantId });

async function day(p: Project, date: string, pageviews: number, visitors = pageviews) {
  await db
    .insert(webMetricDay)
    .values({ ...keys(p), day: date, pageviews, visitors, visits: visitors, bounces: 1, totaltime: 10 });
}

async function dimension(p: Project, date: string, name: string, value: string, count: number) {
  await db.insert(webMetricDimension).values({ ...keys(p), day: date, dimension: name, value, count });
}

async function cleanup() {
  await db.delete(webMetricCompaction);
  const ids = (await db.select({ id: tenant.id }).from(tenant).where(like(tenant.slug, `${SLUG}%`))).map((t) => t.id);
  if (ids.length > 0) {
    await db.delete(site).where(inArray(site.tenantId, ids));
    await db.delete(tenant).where(inArray(tenant.id, ids));
  }
}

beforeAll(async () => {
  await runMigrations();
  umami = await startFakeUmami(process.env.UMAMI_API_KEY!);
  process.env.UMAMI_URL = umami.url;
});

beforeEach(async () => {
  await cleanup();
  await db.insert(webMetricCompaction).values({ day: "2026-11-13" });
  umami.queries.length = 0;
  umami.metrics = { ...DEFAULT_METRICS };
  umami.eventValues = { ...DEFAULT_EVENT_VALUES };
  umami.series = null;
});

afterAll(async () => {
  await cleanup();
  await umami.close();
  await sql.end();
});

describe("tenant dashboard", () => {
  it("adds the closed days to the open one, which is all it asks Umami for", async () => {
    const p = await createProject();
    await day(p, "2026-11-07", 1000); // before the period
    await day(p, "2026-11-09", 20, 10);
    await day(p, "2026-11-13", 5, 4);
    const data = await getSiteDashboard(p.ctx, p.siteId, resolvePeriod("7d", NOW));

    // Fake Umami, today: 7 page views, 3 visitors, 4 visits, 1 bounce and 60 s.
    expect(data!.totals).toEqual({ pageviews: 32, visitors: 17, visits: 18, bounces: 3, totaltime: 80 });
    expect(data!.series.map((s) => s.pageviews)).toEqual([0, 20, 0, 0, 0, 5, 7]);
    expect(data!.series.map((s) => s.visitors)).toEqual([0, 10, 0, 0, 0, 4, 3]);
    expect(umami.queries).toHaveLength(8);
    for (const q of umami.queries) expect(q).toContain(`startAt=${TODAY}&endAt=${NOW.getTime()}`);
  });

  it("adds up the lists, events and wallets and sorts the sum", async () => {
    const p = await createProject();
    await dimension(p, "2026-11-12", "referrer", "google.com", 4);
    await dimension(p, "2026-11-13", "referrer", "example.org", 3);
    await dimension(p, "2026-11-13", "referrer", "google.com", 1);
    await dimension(p, "2026-11-07", "referrer", "old.example", 99); // before the period
    await dimension(p, "2026-11-13", "event", "wallet_disconnected", 6);
    await dimension(p, "2026-11-13", "wallet", "xbull", 5);
    const data = await getSiteDashboard(p.ctx, p.siteId, resolvePeriod("7d", NOW));

    expect(data!.breakdowns.referrer).toEqual([
      { name: "google.com", visitors: 6 },
      { name: "example.org", visitors: 3 },
      { name: "github.com", visitors: 2 },
    ]);
    expect(data!.breakdowns.country).toEqual([
      { name: "DE", visitors: 2 },
      { name: "US", visitors: 1 },
    ]);
    expect(data!.events[0]).toEqual({ name: "wallet_disconnected", count: 7 });
    expect(data!.wallets).toEqual({
      selections: [
        { name: "xbull", count: 6 },
        { name: "varial", count: 2 },
      ],
      disconnects: 7,
    });
  });

  it("12 months: still shows data older than the 183 days raw events used to last", async () => {
    const p = await createProject();
    await day(p, "2026-01-10", 30);
    await day(p, "2026-01-20", 12);
    await day(p, "2026-11-02", 5);
    const data = await getSiteDashboard(p.ctx, p.siteId, resolvePeriod("12m", NOW));
    expect(data!.totals.pageviews).toBe(54);
    expect(data!.series.map((s) => s.pageviews)).toEqual([0, 42, 0, 0, 0, 0, 0, 0, 0, 0, 0, 12]);
    expect(umami.queries.find((q) => q.includes("/pageviews"))).toContain("unit=day");
  });

  it("24 months and all time reach what 12 months does not (RFP 3.3)", async () => {
    const p = await createProject();
    await day(p, "2023-03-10", 1000);
    await dimension(p, "2023-03-10", "country", "BR", 900);
    await day(p, "2025-02-10", 100);
    await day(p, "2026-11-02", 5);
    const pageviews = async (key: "12m" | "24m" | "all") => {
      const data = await getSiteDashboard(p.ctx, p.siteId, await tenantPeriod(p.ctx, key, NOW));
      return [data!.totals.pageviews, data!.series.reduce((n, s) => n + s.pageviews, 0)];
    };
    expect(await pageviews("12m")).toEqual([12, 12]);
    expect(await pageviews("24m")).toEqual([112, 112]);
    expect(await pageviews("all")).toEqual([1112, 1112]);

    const period = await tenantPeriod(p.ctx, "all", NOW);
    expect(period.startAt.toISOString()).toBe("2023-03-01T00:00:00.000Z");
    const data = await getSiteDashboard(p.ctx, p.siteId, period);
    expect(data!.series[0]!.pageviews).toBe(1000);
    expect(data!.breakdowns.country[0]).toEqual({ name: "BR", visitors: 900 });
    expect(data!.previous.pageviews).toBe(0);
  });

  it("all time starts at the tenant's own first day; the operator's covers every active project", async () => {
    const a = await createProject();
    const b = await createProject();
    const removed = await createProject();
    await day(a, "2025-06-10", 1);
    await day(b, "2019-04-10", 1);
    await day(removed, "2018-01-10", 1);
    await db.update(tenant).set({ status: "removed" }).where(inArray(tenant.id, [removed.tenantId]));
    await db.update(tenant).set({ status: "active" }).where(inArray(tenant.id, [a.tenantId, b.tenantId]));

    expect((await tenantPeriod(a.ctx, "all", NOW)).startAt.toISOString()).toBe("2025-06-01T00:00:00.000Z");
    expect((await operatorPeriod(operator, "all", NOW)).startAt.toISOString()).toBe("2019-04-01T00:00:00.000Z");
    // Nothing aggregated yet: the current month, which has the open day.
    const empty = await createProject();
    expect((await tenantPeriod(empty.ctx, "all", NOW)).startAt.toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });

  it("the previous period starts in the middle of a day, which counts in proportion", async () => {
    const p = await createProject();
    // 7 days at 10:37 = 6 days and 10:37, so the previous one starts on November 1 at 13:22.
    await day(p, "2026-10-31", 1000);
    await day(p, "2026-11-01", 40, 20);
    await db.insert(webMetricHour).values([
      { ...keys(p), hour: new Date("2026-11-01T09:00:00Z"), pageviews: 30, visitors: 15 },
      { ...keys(p), hour: new Date("2026-11-01T13:00:00Z"), pageviews: 4, visitors: 3 },
      { ...keys(p), hour: new Date("2026-11-01T20:00:00Z"), pageviews: 6, visitors: 4 },
    ]);
    await day(p, "2026-11-07", 8, 6);
    const data = await getSiteDashboard(p.ctx, p.siteId, resolvePeriod("7d", NOW));
    expect(data!.previous).toEqual({ pageviews: 18, visitors: 11, visits: 11, bounces: 1, totaltime: 13 });
  });

  it("days the job has not compacted yet come from Umami", async () => {
    const p = await createProject();
    await db.delete(webMetricCompaction);
    await db.insert(webMetricCompaction).values({ day: "2026-11-10" });
    await getSiteDashboard(p.ctx, p.siteId, resolvePeriod("7d", NOW));
    expect(umami.queries[0]).toContain(`startAt=${Date.parse("2026-11-11T00:00:00Z")}&`);
  });

  it("the last 24 hours, or a period with nothing compacted, come only from Umami", async () => {
    const p = await createProject();
    await day(p, "2026-11-13", 100);
    const hourly = resolvePeriod("24h", NOW);
    expect((await getSiteDashboard(p.ctx, p.siteId, hourly))!.totals.pageviews).toBe(7);
    expect(umami.queries[0]).toContain(`startAt=${hourly.startAt.getTime()}&`);

    await db.delete(webMetricCompaction);
    umami.queries.length = 0;
    const week = resolvePeriod("7d", NOW);
    expect((await getSiteDashboard(p.ctx, p.siteId, week))!.totals.pageviews).toBe(7);
    expect(umami.queries[0]).toContain(`startAt=${week.startAt.getTime()}&`);
  });
});

describe("operator, demo and comparison", () => {
  it("each project gets the sum of its own closed days, equal to the tenant dashboard", async () => {
    const a = await createProject();
    const b = await createProject();
    await day(a, "2026-11-10", 100);
    await day(b, "2026-11-10", 2);
    await day(a, "2026-11-05", 50);
    const period = resolvePeriod("7d", NOW);

    const { projects } = await getWebOverview(operator, period);
    for (const p of [a, b]) {
      const own = await getSiteDashboard(p.ctx, p.siteId, period);
      const row = projects.find((r) => r.tenantId === p.tenantId)!;
      expect(row.totals).toEqual(own!.totals);
      expect(row.previous).toEqual(own!.previous);
    }
    expect(projects.find((r) => r.tenantId === a.tenantId)!.totals!.pageviews).toBe(107);

    const demo = await getDemoWebOverview({ tenantId: b.tenantId } as DemoContext, period);
    expect(demo.projects.map((r) => [r.tenantId, r.totals!.pageviews])).toEqual([[b.tenantId, 9]]);
  });

  it("the comparison adds up the lists", async () => {
    const a = await createProject();
    const b = await createProject();
    await dimension(a, "2026-11-10", "country", "BR", 8);
    const result = await compareProjects(operator, [a.tenantId, b.tenantId], resolvePeriod("7d", NOW));
    expect(result![0]!.breakdowns!.country[0]).toEqual({ name: "BR", visitors: 8 });
    expect(result![1]!.breakdowns!.country.map((c) => c.name)).toEqual(["DE", "US"]);
  });
});

describe("isolation", () => {
  it("another tenant's site has no dashboard, and its aggregates return nothing", async () => {
    const a = await createProject();
    const b = await createProject();
    await day(b, "2026-11-10", 1000);
    await dimension(b, "2026-11-10", "country", "BR", 8);
    const period = resolvePeriod("7d", NOW);
    expect(await getSiteDashboard(a.ctx, b.siteId, period)).toBeNull();
    const read = await readTenantWebAggregates(a.ctx, [b.siteId], period, new Date(TODAY));
    expect(read.get(b.siteId)).toMatchObject({ totals: { pageviews: 0 }, days: [], dimensions: [] });
  });

  it("a row cannot carry a tenant other than the site's", async () => {
    const a = await createProject();
    const b = await createProject();
    await expect(day({ ...b, tenantId: a.tenantId }, "2026-11-10", 1)).rejects.toThrow();
  });

  it("the gateway and collector users cannot read the aggregates", async () => {
    const { asRole } = await import("./helpers/as-role");
    for (const role of ["stellytics_ingest", "stellytics_collector"] as const) {
      for (const table of ["web_metric_day", "web_metric_hour", "web_metric_dimension", "web_metric_compaction"]) {
        await expect(asRole(role, `select * from ${table}`)).rejects.toThrow(/permission denied/);
      }
    }
  });

  it("the tables hold no column for a visitor, an IP, a User-Agent or a URL", async () => {
    const columns = await sql<{ column_name: string }[]>`
      SELECT DISTINCT column_name FROM information_schema.columns
      WHERE table_name LIKE 'web_metric_%' ORDER BY 1`;
    expect(columns.map((c) => c.column_name)).toEqual([
      "bounces", "compacted_at", "count", "day", "dimension", "hour", "pageviews",
      "site_id", "tenant_id", "totaltime", "value", "visitors", "visits",
    ]);
  });
});
