import { handleRead } from "@/lib/read-api";

export const dynamic = "force-dynamic";

// GET /api/v1/projects?limit=&cursor=: active projects (id, name, slug and counts).
export function GET(request: Request) {
  return handleRead(request, { projectFilter: false }, async (_ctx, _period, projects) => ({ projects }));
}
