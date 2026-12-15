import "server-only";
import type { TenantReadContext } from "../access";
import { sql } from "../db";
import type { Period } from "../period";

// Web aggregates (#198, decision 0019): counts per UTC day, written by
// services/rollup from Umami's raw events once the day has ended. Closed days
// are read here and the open one from Umami; src/lib/umami/stats.ts and
// overview.ts put the two together. Visitors can be summed over days because
// each visitor's session ID is valid for one UTC day only (decision 0018).

const DAY = 86_400_000;
const floorDay = (d: Date) => new Date(Math.floor(d.getTime() / DAY) * DAY);

type Counts = { pageviews: number; visitors: number; visits: number; bounces: number; totaltime: number };

export type WebDimension = "referrer" | "country" | "device" | "browser" | "event" | "wallet";

export type SiteAggregates = {
  totals: Counts;
  previous: Counts;
  days: { at: Date; pageviews: number; visitors: number }[];
  dimensions: { dimension: WebDimension; value: string; count: number }[];
};

// Start of the first day of the period to read from Umami; the days before it
// are in the aggregates. Null when the whole period comes from Umami: by hour,
// which needs the open day and the minutes of the previous one, or with no
// compacted day in it. The job goes day by day without gaps, so one date is
// enough, for every site. It reveals nothing about a tenant.
export async function liveFrom(period: Period): Promise<Date | null> {
  if (period.unit === "hour") return null;
  const [row] = await sql<{ next: string | null }[]>`
    SELECT (max(day) + 1)::text AS next FROM web_metric_compaction WHERE day < ${period.endAt.toISOString()}::timestamptz AT TIME ZONE 'UTC'`;
  if (!row?.next) return null;
  const next = new Date(`${row.next}T00:00:00Z`);
  const today = floorDay(period.endAt);
  const cut = next < today ? next : today;
  return cut > period.startAt ? cut : null;
}

// Aggregates of the tenant's own sites; IDs of another tenant return nothing.
export function readTenantWebAggregates(
  ctx: TenantReadContext,
  siteIds: string[],
  period: Period,
  until: Date,
): Promise<Map<string, SiteAggregates>> {
  return queryWebAggregates(ctx.tenantId, siteIds, period, until);
}

// INTERNAL to src/lib/data/: with a null tenant it does not filter by tenant.
// Only operator/web-metrics.ts, which requires an OperatorContext, does that.
//
// The previous period is the one Umami compares with: as long as the time
// elapsed in the current one, ending where it starts, so it usually begins in
// the middle of a day. The aggregates have no sessions to split that first day
// by the minute, so it counts in proportion to its page views from that hour on.
export async function queryWebAggregates(
  tenantId: string | null,
  siteIds: string[],
  period: Period,
  until: Date,
): Promise<Map<string, SiteAggregates>> {
  const empty = (): SiteAggregates => ({
    totals: { pageviews: 0, visitors: 0, visits: 0, bounces: 0, totaltime: 0 },
    previous: { pageviews: 0, visitors: 0, visits: 0, bounces: 0, totaltime: 0 },
    days: [],
    dimensions: [],
  });
  const result = new Map(siteIds.map((id) => [id, empty()]));
  if (siteIds.length === 0) return result;

  const before = new Date(2 * period.startAt.getTime() - period.endAt.getTime());
  const date = (d: Date) => d.toISOString().slice(0, 10);
  // The IDs go as JSON and the dates as text: the driver does not serialize
  // text arrays or Date here.
  const own = sql`m.site_id IN (SELECT value::uuid FROM json_array_elements_text(${JSON.stringify(siteIds)}::json))
    ${tenantId === null ? sql`` : sql`AND m.tenant_id = ${tenantId}`}`;

  const [days, previous, dimensions] = await Promise.all([
    sql<({ site_id: string; day: string } & Record<keyof Counts, string>)[]>`
      SELECT m.site_id, m.day::text AS day, m.pageviews, m.visitors, m.visits, m.bounces, m.totaltime
      FROM web_metric_day m
      WHERE ${own} AND m.day >= ${date(period.startAt)}::date AND m.day < ${date(until)}::date
      ORDER BY m.day`,
    sql<({ site_id: string } & Record<keyof Counts, string>)[]>`
      SELECT site_id, round(sum(pageviews * share)) AS pageviews, round(sum(visitors * share)) AS visitors,
        round(sum(visits * share)) AS visits, round(sum(bounces * share)) AS bounces,
        round(sum(totaltime * share)) AS totaltime
      FROM (
        SELECT m.*, CASE WHEN m.day > ${date(before)}::date THEN 1 ELSE (
          SELECT coalesce(sum(h.pageviews), 0) FROM web_metric_hour h
          WHERE h.site_id = m.site_id AND h.hour >= date_trunc('hour', ${before.toISOString()}::timestamptz, 'UTC')
            AND h.hour < (m.day + 1)::timestamp AT TIME ZONE 'UTC'
        ) / nullif(m.pageviews, 0)::numeric END AS share
        FROM web_metric_day m
        WHERE ${own} AND m.day >= ${date(before)}::date AND m.day < ${date(period.startAt)}::date
      ) d
      GROUP BY site_id`,
    sql<{ site_id: string; dimension: WebDimension; value: string; count: string }[]>`
      SELECT m.site_id, m.dimension, m.value, sum(m.count) AS count
      FROM web_metric_dimension m
      WHERE ${own} AND m.day >= ${date(period.startAt)}::date AND m.day < ${date(until)}::date
      GROUP BY 1, 2, 3`,
  ]);

  const counts = (r: Record<keyof Counts, string>): Counts => ({
    pageviews: Number(r.pageviews),
    visitors: Number(r.visitors),
    visits: Number(r.visits),
    bounces: Number(r.bounces),
    totaltime: Number(r.totaltime),
  });
  for (const r of days) {
    const site = result.get(r.site_id)!;
    const c = counts(r);
    for (const key of Object.keys(c) as (keyof Counts)[]) site.totals[key] += c[key];
    site.days.push({ at: new Date(`${r.day}T00:00:00Z`), pageviews: c.pageviews, visitors: c.visitors });
  }
  for (const r of previous) result.get(r.site_id)!.previous = counts(r);
  for (const r of dimensions) {
    result.get(r.site_id)!.dimensions.push({ dimension: r.dimension, value: r.value, count: Number(r.count) });
  }
  return result;
}
