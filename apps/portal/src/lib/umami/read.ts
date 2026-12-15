import "server-only";
import type { Period } from "../period";
import { umamiRequest } from "./http";

// Umami reads by the site's ID in Umami. INTERNAL to src/lib/umami/: the
// caller has already checked where the ID came from (the tenant's site, in
// stats.ts, or the operator's list of active projects, in overview.ts). The
// lint rule forbids importing this file outside src/lib/umami/, like http.ts,
// because the E2 spec (section 4) does not let a public function accept the
// Umami ID.
//
// Format checked on Umami 3.4.1 (ADR 0001): `y` of /metrics counts visitors;
// /pageviews only returns the buckets with data.

export type Totals = {
  pageviews: number;
  visitors: number;
  visits: number;
  bounces: number;
  totaltime: number;
};

export function addTotals(a: Totals, b: Totals): Totals {
  return {
    pageviews: a.pageviews + b.pageviews,
    visitors: a.visitors + b.visitors,
    visits: a.visits + b.visits,
    bounces: a.bounces + b.bounces,
    totaltime: a.totaltime + b.totaltime,
  };
}

// Items to ask Umami for when its list is added to the aggregates' (#198): an
// item outside its top 10 may be in the sum's. It is Umami's own default.
export const MERGE_LIMIT = 500;

// Adds up lists of the same dimension, from most to least frequent.
export function mergePoints(lists: Point[][]): Point[] {
  const sum = new Map<string, number>();
  for (const list of lists) for (const p of list) sum.set(p.x ?? "", (sum.get(p.x ?? "") ?? 0) + Number(p.y));
  return [...sum].map(([x, y]) => ({ x, y })).sort((a, b) => b.y - a.y || a.x.localeCompare(b.x));
}

export type SiteStats = Totals & { comparison: Totals };

export type Point = { x: string | null; y: number };

export const BREAKDOWNS = ["referrer", "country", "device", "browser"] as const;
export type Breakdown = (typeof BREAKDOWNS)[number];

function range(period: Pick<Period, "startAt" | "endAt">): string {
  return `startAt=${period.startAt.getTime()}&endAt=${period.endAt.getTime()}`;
}

export function readStats(umamiWebsiteId: string, period: Pick<Period, "startAt" | "endAt">) {
  return umamiRequest<SiteStats>(`/api/websites/${umamiWebsiteId}/stats?${range(period)}`);
}

export function readSeries(umamiWebsiteId: string, period: Period) {
  return umamiRequest<{ pageviews: Point[]; sessions: Point[] }>(
    `/api/websites/${umamiWebsiteId}/pageviews?${range(period)}&unit=${period.unit}&timezone=UTC`,
  );
}

export function readBreakdown(umamiWebsiteId: string, type: Breakdown, period: Period, limit: number) {
  return umamiRequest<Point[]>(`/api/websites/${umamiWebsiteId}/metrics?${range(period)}&type=${type}&limit=${limit}`);
}

// Custom events (#50). In Umami 3.4.1, /metrics?type=event returns only custom
// events and `y` counts events (count(*)), not visitors.
export function readEvents(umamiWebsiteId: string, period: Period, limit: number) {
  return umamiRequest<Point[]>(`/api/websites/${umamiWebsiteId}/metrics?${range(period)}&type=event&limit=${limit}`);
}

// Count per value of one event property (/event-data/values in 3.4.1: `total`
// counts events, at most 100 values, in descending order).
export type PropertyValue = { value: string; total: number };

export function readEventValues(umamiWebsiteId: string, period: Period, eventName: string, propertyName: string) {
  const query = new URLSearchParams({ eventName, propertyName });
  return umamiRequest<PropertyValue[]>(`/api/websites/${umamiWebsiteId}/event-data/values?${range(period)}&${query}`);
}
