import "server-only";
import type { OperatorContext } from "../../access";
import type { Period } from "../../period";
import { queryWebAggregates, type SiteAggregates } from "../web-metrics";

// Web aggregates of sites of any tenant, for the SCF operator's dashboards (#198).
export function readOperatorWebAggregates(
  ctx: OperatorContext,
  siteIds: string[],
  period: Period,
  until: Date,
): Promise<Map<string, SiteAggregates>> {
  // The context filters nothing here: requiring it proves that the caller is an operator.
  void ctx;
  return queryWebAggregates(null, siteIds, period, until);
}
