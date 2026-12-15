import "server-only";
import type { TenantContext, TenantReadContext } from "../access";
import type { Period } from "../period";
import { getSite } from "../data/sites";
import { liveFrom, readTenantWebAggregates, type WebDimension } from "../data/web-metrics";
import {
  addTotals,
  type Breakdown,
  BREAKDOWNS,
  MERGE_LIMIT,
  mergePoints,
  type Point,
  readBreakdown,
  readEvents,
  readEventValues,
  readSeries,
  readStats,
  type SiteStats,
  type Totals,
} from "./read";

// The pages handle the Umami failure without importing the HTTP client (lint rule).
export { UmamiError } from "./http";
export type { Breakdown, SiteStats, Totals };

// Web statistics read. Takes the portal's site ID, never Umami's: the Umami
// ID is only obtained after checking that the site belongs to the context's
// tenant (ADR 0003). Another tenant's site returns null without calling Umami.
//
// Since #198 Umami keeps the raw events for a few days only: the dashboard
// reads the closed days from the aggregates (src/lib/data/web-metrics.ts) and
// only the rest of the period from Umami.

// Straight from Umami, so limited to its raw retention.

export async function getSiteStats(
  ctx: TenantContext,
  siteId: string,
  range: { startAt: Date; endAt: Date },
): Promise<SiteStats | null> {
  const found = await getSite(ctx, siteId);
  if (!found) return null;
  return readStats(found.umamiWebsiteId, range);
}

// Tenant web dashboard (#28): the 7 minimum metrics of a site in a period.
// Checked on Umami 3.4.1 (open item of ADR 0001):
// - /stats: pageviews, visitors, visits, bounces and total time, with the
//   previous period of the same size in `comparison`;
// - /metrics?type=referrer|country|device|browser: sorted lists in which `y`
//   counts visitors (unique sessions), not pageviews;
// - /pageviews: series per hour, day or month, only with the buckets that have data.

export const TOP_LIMIT = 10;

// Custom events and wallets (#50, ADR 0015). The event list is read with room
// to spare (EVENT_FETCH_LIMIT names) so disconnections are found even outside
// the top 10; the dashboard shows only TOP_LIMIT.
export const EVENT_FETCH_LIMIT = 100;
export const WALLET_SELECTED = "wallet_selected";
export const WALLET_DISCONNECTED = "wallet_disconnected";

export type RankedItem = { name: string; visitors: number };
export type CountedItem = { name: string; count: number };

export type SiteDashboard = {
  totals: Totals;
  previous: Totals;
  // One point per bucket of the period, including the empty ones.
  series: { at: Date; pageviews: number; visitors: number }[];
  breakdowns: Record<Breakdown, RankedItem[]>;
  // Custom events by name, counted in events.
  events: CountedItem[];
  // Wallets Kit adapter events (script v1.3.0+): selections per wallet module
  // id and the total of disconnections.
  wallets: { selections: CountedItem[]; disconnects: number };
};

// Null when the site does not belong to the context's tenant (or is archived):
// in that case no call reaches Umami.
export async function getSiteDashboard(
  ctx: TenantReadContext,
  siteId: string,
  period: Period,
): Promise<SiteDashboard | null> {
  const found = await getSite(ctx, siteId);
  if (!found) return null;
  const id = found.umamiWebsiteId;
  const live = await liveFrom(period);
  if (live) return mergedDashboard(ctx, found, period, live);
  const [stats, series, events, walletValues, ...lists] = await Promise.all([
    readStats(id, period),
    readSeries(id, period),
    readEvents(id, period, EVENT_FETCH_LIMIT),
    readEventValues(id, period, WALLET_SELECTED, "wallet"),
    ...BREAKDOWNS.map((type) => readBreakdown(id, type, period, TOP_LIMIT)),
  ]);
  const eventCounts = events.map((p) => ({ name: p.x ?? "", count: Number(p.y) }));

  const byTime = (points: Point[]) => new Map(points.map((p) => [Date.parse(p.x ?? ""), Number(p.y)]));
  const pageviews = byTime(series.pageviews);
  const sessions = byTime(series.sessions);
  const { comparison, ...totals } = stats;

  return {
    totals,
    previous: comparison,
    series: period.buckets.map((at) => ({
      at,
      pageviews: pageviews.get(at.getTime()) ?? 0,
      visitors: sessions.get(at.getTime()) ?? 0,
    })),
    breakdowns: Object.fromEntries(
      BREAKDOWNS.map((type, i) => [
        type,
        lists[i]!.map((p) => ({ name: p.x ?? "", visitors: Number(p.y) })),
      ]),
    ) as Record<Breakdown, RankedItem[]>,
    events: eventCounts.slice(0, TOP_LIMIT),
    wallets: {
      selections: walletValues.slice(0, TOP_LIMIT).map((v) => ({ name: v.value, count: Number(v.total) })),
      disconnects: eventCounts.find((e) => e.name === WALLET_DISCONNECTED)?.count ?? 0,
    },
  };
}

// The same dashboard with the days before `live` from the aggregates and the
// rest from Umami, added up.
async function mergedDashboard(
  ctx: TenantReadContext,
  site: { id: string; umamiWebsiteId: string },
  period: Period,
  live: Date,
): Promise<SiteDashboard> {
  const id = site.umamiWebsiteId;
  // By day even in a monthly period: each day goes to its bucket below.
  const rest: Period = { ...period, startAt: live, unit: "day" };
  const [aggregates, stats, series, events, walletValues, ...lists] = await Promise.all([
    readTenantWebAggregates(ctx, [site.id], period, live),
    readStats(id, rest),
    readSeries(id, rest),
    readEvents(id, rest, MERGE_LIMIT),
    readEventValues(id, rest, WALLET_SELECTED, "wallet"),
    ...BREAKDOWNS.map((type) => readBreakdown(id, type, rest, MERGE_LIMIT)),
  ]);
  const closed = aggregates.get(site.id)!;
  const merged = (dimension: WebDimension, points: Point[]) =>
    mergePoints([
      closed.dimensions.filter((d) => d.dimension === dimension).map((d) => ({ x: d.value, y: d.count })),
      points,
    ]).map((p) => ({ name: p.x ?? "", count: p.y }));

  const points = period.buckets.map((at) => ({ at, pageviews: 0, visitors: 0 }));
  const add = (at: number, key: "pageviews" | "visitors", n: number) => {
    const bucket = points.findLast((p) => p.at.getTime() <= at);
    if (bucket) bucket[key] += n;
  };
  for (const day of closed.days) {
    add(day.at.getTime(), "pageviews", day.pageviews);
    add(day.at.getTime(), "visitors", day.visitors);
  }
  for (const p of series.pageviews) add(Date.parse(p.x ?? ""), "pageviews", Number(p.y));
  for (const p of series.sessions) add(Date.parse(p.x ?? ""), "visitors", Number(p.y));

  const eventCounts = merged("event", events);
  return {
    totals: addTotals(closed.totals, stats),
    previous: closed.previous,
    series: points,
    breakdowns: Object.fromEntries(
      BREAKDOWNS.map((type, i) => [
        type,
        merged(type, lists[i]!)
          .slice(0, TOP_LIMIT)
          .map(({ name, count }) => ({ name, visitors: count })),
      ]),
    ) as Record<Breakdown, RankedItem[]>,
    events: eventCounts.slice(0, TOP_LIMIT),
    wallets: {
      selections: merged(
        "wallet",
        walletValues.map((v) => ({ x: v.value, y: Number(v.total) })),
      ).slice(0, TOP_LIMIT),
      disconnects: eventCounts.find((e) => e.name === WALLET_DISCONNECTED)?.count ?? 0,
    },
  };
}
