import { getWebOverview } from "@/lib/umami/overview";
import { handleRead, inPageOrder, periodBody } from "@/lib/read-api";

export const dynamic = "force-dynamic";

// GET /api/v1/web?period=7d&project=&limit=&cursor=: web metrics of each active project, the same as
// the /operator/web dashboard. `totals` and `previous` are null when Umami did
// not answer for one of the project's sites; `unavailable` counts them in the page.
// `previous` is also null for all time, which has no previous period.
export function GET(request: Request) {
  return handleRead(request, { projectFilter: true }, async (ctx, period, page) => {
    const { projects, unavailable } = await getWebOverview(ctx, period, page.map((p) => p.id));
    return {
      period: periodBody(period),
      unavailable,
      projects: inPageOrder(page, projects).map((p) => ({
        id: p.tenantId,
        name: p.name,
        slug: p.slug,
        websites: p.sites,
        totals: p.totals,
        previous: period.key === "all" ? null : p.previous,
      })),
    };
  });
}
