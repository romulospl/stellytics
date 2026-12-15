import "server-only";
import { requireDemoContext } from "./access";
import { tenantPeriod } from "./data/history";
import { cachedDemo } from "./demo-cache";
import { SAMPLE_SINCE } from "./demo-sample";
import { env } from "./env";
import { parsePeriodKey, type Period, resolvePeriod } from "./period";

// Period of the public demo pages, from the raw `?period=` value. "All time"
// starts at the demo tenant's first data, or at a fixed date with sample data,
// where nothing is read.
export async function demoPeriod(raw: unknown): Promise<Period> {
  const key = parsePeriodKey(raw);
  if (!env.demoTenantSlug) return resolvePeriod(key, new Date(), SAMPLE_SINCE);
  if (key !== "all") return resolvePeriod(key);
  const ctx = await requireDemoContext();
  return cachedDemo(`period:${ctx.tenantId}:all`, () => tenantPeriod(ctx, key));
}
