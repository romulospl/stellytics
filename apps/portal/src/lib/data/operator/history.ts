import "server-only";
import type { OperatorContext } from "../../access";
import { type Period, type PeriodKey, resolvePeriod } from "../../period";
import { historyStart } from "../history";

// The period for the SCF operator; "all" starts at the first day of any active
// project, so every project is compared over the same time.
export async function operatorPeriod(ctx: OperatorContext, key: PeriodKey, now: Date = new Date()): Promise<Period> {
  // The context filters nothing here: requiring it proves that the caller is an operator.
  void ctx;
  return resolvePeriod(key, now, key === "all" ? await historyStart(null, now) : undefined);
}
