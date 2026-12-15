import "server-only";
import type { TenantReadContext } from "../access";
import { sql } from "../db";
import { type Period, type PeriodKey, resolvePeriod } from "../period";

// Start of the "All time" period (RFP 3.3: the aggregates do not expire, so
// they must stay readable): the first day with web or API aggregates.

// What the jobs may not have aggregated yet: the open day, and the one before
// it while it waits for the next run.
const NOT_AGGREGATED = 2 * 86_400_000;

// The period for a tenant; "all" starts at that tenant's own first day.
export async function tenantPeriod(ctx: TenantReadContext, key: PeriodKey, now: Date = new Date()): Promise<Period> {
  return resolvePeriod(key, now, key === "all" ? await historyStart(ctx.tenantId, now) : undefined);
}

// INTERNAL to src/lib/data/: with a null tenant it covers every active project.
// Only operator/history.ts, which requires an OperatorContext, does that.
//
// One index lookup per site and per project, instead of a min() over the whole
// tables, which only grow.
export async function historyStart(tenantId: string | null, now: Date): Promise<Date> {
  const own = tenantId === null ? sql`t.status = 'active'` : sql`t.id = ${tenantId}`;
  const [row] = await sql<{ since: Date | string | null }[]>`
    SELECT least(
      (SELECT min(d.day)::timestamp AT TIME ZONE 'UTC' FROM tenant t JOIN site s ON s.tenant_id = t.id
        CROSS JOIN LATERAL (SELECT min(m.day) AS day FROM web_metric_day m WHERE m.site_id = s.id) d
        WHERE ${own}),
      (SELECT min(d.at) FROM tenant t
        CROSS JOIN LATERAL (SELECT min(m.bucket_start) AS at FROM api_metric_1d m WHERE m.tenant_id = t.id) d
        WHERE ${own})
    ) AS since`;
  const open = new Date(now.getTime() - NOT_AGGREGATED);
  const since = row?.since ? new Date(row.since) : open;
  return since < open ? since : open;
}
