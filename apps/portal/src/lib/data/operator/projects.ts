import "server-only";
import { sql } from "../../db";
import type { OperatorContext } from "../../access";

// Active projects for the SCF read API (#48), one page at a time (#199). Same
// criterion as the global dashboards: a removed or pending project does not
// appear.

export type ActiveProject = {
  id: string;
  name: string;
  slug: string;
  websites: number;
  apiServices: number;
};

export type ProjectPageQuery = {
  // Only these projects; null for all.
  slugs: string[] | null;
  // Slug of the last project of the previous page; null for the first page.
  after: string | null;
  limit: number;
};

// `last` is the slug to continue after; null on the last page.
export type ProjectPage = { projects: ActiveProject[]; last: string | null };

// Ordered by slug, which is unique: walking the pages returns each project
// once, even if others are created or removed meanwhile. Null when one of the
// requested slugs is not an active project, without saying whether it exists.
export async function listProjectPage(ctx: OperatorContext, query: ProjectPageQuery): Promise<ProjectPage | null> {
  // The context filters nothing here: requiring it proves that the caller is an operator.
  void ctx;
  const slugs = query.slugs && [...new Set(query.slugs)];
  // The slugs go as JSON: the driver does not serialize text arrays here.
  const requested = slugs
    ? sql`AND t.slug IN (SELECT json_array_elements_text(${JSON.stringify(slugs)}::json))`
    : sql``;
  if (slugs) {
    const [found] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM tenant t WHERE t.status = 'active' ${requested}`;
    if (found!.n !== slugs.length) return null;
  }
  const rows = await sql<{ id: string; name: string; slug: string; websites: string; api_services: string }[]>`
    SELECT t.id, t.name, t.slug,
      (SELECT count(*) FROM site s WHERE s.tenant_id = t.id AND s.archived_at IS NULL) AS websites,
      (SELECT count(*) FROM api_service a WHERE a.tenant_id = t.id AND a.archived_at IS NULL) AS api_services
    FROM tenant t
    WHERE t.status = 'active' ${requested}
      ${query.after === null ? sql`` : sql`AND t.slug COLLATE "C" > ${query.after}`}
    ORDER BY t.slug COLLATE "C"
    LIMIT ${query.limit + 1}`;
  const projects = rows.slice(0, query.limit).map((r) => ({
    id: r.id,
    name: r.name,
    slug: r.slug,
    websites: Number(r.websites),
    apiServices: Number(r.api_services),
  }));
  return { projects, last: rows.length > query.limit ? projects.at(-1)!.slug : null };
}
