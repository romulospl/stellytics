// SCF operator (#19): rule D2 in the database, admin command, development
// seed and global view, against the DATABASE_URL Postgres.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OperatorContext } from "@/lib/access";
import {
  approveTenant,
  getTenantDetail,
  listPendingTenants,
  listTenants,
  rejectTenant,
  REASON_MAX,
  reactivateTenant,
  removeTenant,
  TenantStatusError,
} from "@/lib/data/operator/tenants";
import { db, sql } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { apiService, auditLog, ingestKey, session, site, tenant, tenantMember, user } from "@/lib/db/schema";

const run = promisify(execFile);
const SCRIPTS = path.join(import.meta.dirname, "..", "scripts");
const DOMAIN = "@operator-test.stellytics.invalid";
const SLUG = "operator-test-";
const PASSWORD = "operator-password-123";
// Only the test builds the context by hand; in the portal it comes from requireOperatorContext().
// The userId is filled in beforeAll with a real operator, because
// tenant.status_changed_by points to user.id.
let operator = { userId: "test-operator" } as OperatorContext;

// Runs a portal script with the test database and without Umami.
async function script(name: string, args: string[], env: Record<string, string> = {}) {
  const base = { ...process.env };
  delete base.UMAMI_API_KEY;
  try {
    const { stdout, stderr } = await run("node", [path.join(SCRIPTS, name), ...args], {
      env: { ...base, ...env },
    });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, out: e.stdout + e.stderr };
  }
}

async function createUser(role: "tenant" | "operator" = "tenant") {
  const id = randomUUID();
  const email = `${id}${DOMAIN}`;
  await db.insert(user).values({ id, name: "Test", email, emailVerified: true, role });
  return { id, email };
}

async function createTenant(status: "active" | "removed" | "pending" = "active") {
  const [created] = await db
    .insert(tenant)
    .values({ name: "Operator test", slug: `${SLUG}${randomUUID()}`, status })
    .returning();
  return created!;
}

async function cleanup() {
  const ids = (await db.select({ id: tenant.id }).from(tenant).where(like(tenant.slug, `${SLUG}%`))).map(
    (t) => t.id,
  );
  if (ids.length > 0) {
    await db.delete(ingestKey).where(inArray(ingestKey.tenantId, ids));
    await db.delete(apiService).where(inArray(apiService.tenantId, ids));
    await db.delete(site).where(inArray(site.tenantId, ids));
    await db.delete(tenantMember).where(inArray(tenantMember.tenantId, ids));
    await db.delete(tenant).where(inArray(tenant.id, ids));
  }
  await db.delete(user).where(like(user.email, `%${DOMAIN}`));
}

beforeAll(async () => {
  await runMigrations();
  await cleanup();
  operator = { userId: (await createUser("operator")).id } as OperatorContext;
});

afterAll(async () => {
  await cleanup();
  await sql.end();
});

describe("an operator is not a tenant member (D2) in the database", () => {
  it("refuses to put an operator in a tenant", async () => {
    const op = await createUser("operator");
    const t = await createTenant();
    await expect(db.insert(tenantMember).values({ tenantId: t.id, userId: op.id })).rejects.toMatchObject({
      cause: { message: expect.stringContaining("D2") },
    });
  });

  it("refuses to promote a tenant member to operator", async () => {
    const member = await createUser();
    const t = await createTenant();
    await db.insert(tenantMember).values({ tenantId: t.id, userId: member.id, role: "owner" });
    await expect(db.update(user).set({ role: "operator" }).where(eq(user.id, member.id))).rejects.toMatchObject({
      cause: { message: expect.stringContaining("D2") },
    });
  });
});

describe("admin command", () => {
  it("create creates an operator with a confirmed e-mail, without a tenant, and records it in the audit_log", async () => {
    const email = `new-op${DOMAIN}`;
    const result = await script("operator.mjs", ["create", "--email", email, "--name", "SCF"], {
      OPERATOR_PASSWORD: PASSWORD,
    });
    expect(result).toMatchObject({ code: 0 });
    expect(result.out).not.toContain(PASSWORD);

    const [created] = await db.select().from(user).where(eq(user.email, email));
    expect(created).toMatchObject({ role: "operator", emailVerified: true });
    expect(await db.select().from(tenantMember).where(eq(tenantMember.userId, created!.id))).toEqual([]);
    const entries = (await db.select().from(auditLog).where(eq(auditLog.action, "operator.created"))).filter(
      (a) => (a.details as { userId?: string }).userId === created!.id,
    );
    // Null actor: the action came from the admin command.
    expect(entries).toMatchObject([{ actorUserId: null }]);
  });

  it("create rejects a short password", async () => {
    const result = await script("operator.mjs", ["create", "--email", `short${DOMAIN}`, "--name", "X"], {
      OPERATOR_PASSWORD: "short",
    });
    expect(result.code).toBe(1);
    expect(await db.select().from(user).where(eq(user.email, `short${DOMAIN}`))).toEqual([]);
  });

  it("promote and demote change the role, record it and end the sessions", async () => {
    const target = await createUser();
    await db.insert(session).values({
      id: randomUUID(),
      token: randomUUID(),
      userId: target.id,
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect((await script("operator.mjs", ["promote", "--email", target.email])).code).toBe(0);
    let [row] = await db.select().from(user).where(eq(user.id, target.id));
    expect(row!.role).toBe("operator");
    expect(await db.select().from(session).where(eq(session.userId, target.id))).toEqual([]);

    expect((await script("operator.mjs", ["demote", "--email", target.email])).code).toBe(0);
    [row] = await db.select().from(user).where(eq(user.id, target.id));
    expect(row!.role).toBe("tenant");

    const actions = (await db.select().from(auditLog))
      .filter((a) => (a.details as { userId?: string }).userId === target.id)
      .map((a) => a.action);
    expect(actions).toEqual(["operator.promoted", "operator.demoted"]);
  });

  it("promote refuses a tenant member and changes nothing", async () => {
    const member = await createUser();
    const t = await createTenant();
    await db.insert(tenantMember).values({ tenantId: t.id, userId: member.id, role: "owner" });

    const result = await script("operator.mjs", ["promote", "--email", member.email]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("D2");
    const [row] = await db.select().from(user).where(eq(user.id, member.id));
    expect(row!.role).toBe("tenant");
  });

  it("regular user sign-up does not create an operator", async () => {
    const email = `plain${DOMAIN}`;
    const result = await script("create-user.mjs", ["--email", email, "--name", "X", "--role", "operator"], {
      PORTAL_USER_PASSWORD: PASSWORD,
    });
    // The --role option no longer exists: the script rejects the argument.
    expect(result.code).not.toBe(0);
    expect(await db.select().from(user).where(eq(user.email, email))).toEqual([]);
  });
});

// erase-project: the script's copy of "Erase project data" (#154), used to
// erase again after a restore to a point in time (backup-and-restore runbook).
describe("admin command: erase-project", () => {
  // A project with an owner, one site, one service and one API metric point.
  async function createProject() {
    const t = await createTenant();
    const owner = await createUser();
    await db.insert(tenantMember).values({ tenantId: t.id, userId: owner.id, role: "owner" });
    const umamiWebsiteId = randomUUID();
    const [s] = await db
      .insert(site)
      .values({ tenantId: t.id, name: "Site", domain: `${t.slug}.example`, umamiWebsiteId })
      .returning();
    await sql`INSERT INTO web_metric_day VALUES (${s!.id}, ${t.id}, '2026-01-10', 3, 2, 2, 1, 10)`;
    const [service] = await db.insert(apiService).values({ tenantId: t.id, name: "api" }).returning();
    await sql`
      INSERT INTO api_metric_1m (bucket_start, tenant_id, api_service_id, route, method, status_code,
                                 request_count, duration_sum, duration_buckets)
      VALUES (${new Date().toISOString()}, ${t.id}, ${service!.id}, '/r', 'GET', 200, 3, 0.3,
              '{0,0,0,3,0,0,0,0,0,0,0,0,0,0,0}'::bigint[])`;
    return { tenant: t, owner, umamiWebsiteId };
  }

  async function left(tenantId: string) {
    const [metrics] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM api_metric_1m WHERE tenant_id = ${tenantId}`;
    const [web] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM web_metric_day WHERE tenant_id = ${tenantId}`;
    return {
      sites: (await db.select().from(site).where(eq(site.tenantId, tenantId))).length,
      services: (await db.select().from(apiService).where(eq(apiService.tenantId, tenantId))).length,
      metrics: metrics!.n,
      webDays: web!.n,
    };
  }

  // Umami stand-in: records the requests and answers `status` to all of them.
  async function fakeUmami(status = 200) {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.writeHead(status, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const env = { UMAMI_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, UMAMI_API_KEY: "umami_test" };
    return { requests, env, close: () => new Promise((resolve) => server.close(resolve)) };
  }

  it("without --yes it shows what would be erased and erases nothing", async () => {
    const p = await createProject();
    const umami = await fakeUmami();
    try {
      const result = await script("operator.mjs", ["erase-project", "--slug", p.tenant.slug], umami.env);
      expect(result).toMatchObject({ code: 0 });
      expect(result.out).toContain("1 site(s)");
      expect(result.out).toContain("Nothing was erased");
      expect(umami.requests).toEqual([]);
      expect(await left(p.tenant.id)).toEqual({ sites: 1, services: 1, metrics: 1, webDays: 1 });
    } finally {
      await umami.close();
    }
  });

  it("with --yes it erases the sites in Umami and the data, keeps the project row as removed and records it", async () => {
    const p = await createProject();
    const umami = await fakeUmami();
    try {
      const result = await script("operator.mjs", ["erase-project", "--slug", p.tenant.slug, "--yes"], umami.env);
      expect(result).toMatchObject({ code: 0 });
      expect(umami.requests).toEqual([`DELETE /api/websites/${p.umamiWebsiteId} Bearer umami_test`]);
      expect(result.out).not.toContain("umami_test");
    } finally {
      await umami.close();
    }
    expect(await left(p.tenant.id)).toEqual({ sites: 0, services: 0, metrics: 0, webDays: 0 });
    const [row] = await db.select().from(tenant).where(eq(tenant.id, p.tenant.id));
    expect(row).toMatchObject({ status: "removed", statusChangedBy: null });
    expect(row!.statusReason).toContain("administration script");
    const entries = await db.select().from(auditLog).where(eq(auditLog.tenantId, p.tenant.id));
    // Null actor: the action came from the admin command.
    expect(entries).toMatchObject([{ action: "tenant.purged", actorUserId: null, details: { sites: 1 } }]);
    // Without --owner-account the owner's account stays.
    expect(await db.select().from(user).where(eq(user.id, p.owner.id))).toHaveLength(1);
  });

  it("with --owner-account it also deletes the owner's account and anonymizes the record", async () => {
    const p = await createProject();
    const umami = await fakeUmami(404); // the site already left Umami: counts as success
    try {
      const result = await script(
        "operator.mjs",
        ["erase-project", "--slug", p.tenant.slug, "--owner-account", "--yes"],
        umami.env,
      );
      expect(result).toMatchObject({ code: 0 });
      expect(result.out).not.toContain(p.owner.email);
    } finally {
      await umami.close();
    }
    expect(await left(p.tenant.id)).toEqual({ sites: 0, services: 0, metrics: 0, webDays: 0 });
    expect(await db.select().from(user).where(eq(user.id, p.owner.id))).toEqual([]);
    expect(await db.select().from(tenantMember).where(eq(tenantMember.tenantId, p.tenant.id))).toEqual([]);
    const entries = await db.select().from(auditLog).where(eq(auditLog.tenantId, p.tenant.id));
    expect(entries.map((e) => [e.action, e.actorUserId]).sort()).toEqual([
      ["account.deleted", "[erased]"],
      ["tenant.purged", null],
    ]);
  });

  it("refuses before erasing anything when Umami fails or is not configured", async () => {
    const p = await createProject();
    const umami = await fakeUmami(500);
    try {
      const failed = await script("operator.mjs", ["erase-project", "--slug", p.tenant.slug, "--yes"], umami.env);
      expect(failed.code).toBe(1);
      expect(failed.out).toContain("Umami answered 500");
    } finally {
      await umami.close();
    }
    const unset = await script("operator.mjs", ["erase-project", "--slug", p.tenant.slug, "--yes"], { UMAMI_URL: "" });
    expect(unset.code).toBe(1);
    expect(unset.out).toContain("UMAMI_URL and UMAMI_API_KEY");
    expect(await left(p.tenant.id)).toEqual({ sites: 1, services: 1, metrics: 1, webDays: 1 });
    expect(await db.select().from(auditLog).where(eq(auditLog.tenantId, p.tenant.id))).toEqual([]);
  });

  it("refuses an unknown slug and a missing --slug", async () => {
    const unknown = await script("operator.mjs", ["erase-project", "--slug", `${SLUG}missing`, "--yes"]);
    expect(unknown).toMatchObject({ code: 1 });
    expect(unknown.out).toContain("No project with the slug");
    expect(await script("operator.mjs", ["erase-project"])).toMatchObject({ code: 1 });
  });
});

describe("development seed", () => {
  it("creates 2 projects and 1 operator, and can run again", async () => {
    const env = { SEED_PASSWORD: PASSWORD };
    expect((await script("seed.mjs", [], env)).code).toBe(0);
    const again = await script("seed.mjs", [], env);
    expect(again.code).toBe(0);
    expect(again.out).toContain("already existed");

    const seeded = await db.select().from(tenant).where(inArray(tenant.slug, ["seed-project-a", "seed-project-b"]));
    expect(seeded).toHaveLength(2);
    for (const t of seeded) {
      const members = await db.select().from(tenantMember).where(eq(tenantMember.tenantId, t.id));
      expect(members).toMatchObject([{ role: "owner" }]);
      expect(await db.select().from(ingestKey).where(eq(ingestKey.tenantId, t.id))).toHaveLength(1);
    }
    const [op] = await db.select().from(user).where(eq(user.email, "operator@seed.stellytics.localhost"));
    expect(op).toMatchObject({ role: "operator", emailVerified: true });
    expect(await db.select().from(tenantMember).where(eq(tenantMember.userId, op!.id))).toEqual([]);
  });
});

describe("operator's global view", () => {
  it("lists all tenants, including removed ones, with the counts", async () => {
    const active = await createTenant();
    const removed = await createTenant("removed");
    const owner = await createUser();
    await db.insert(tenantMember).values({ tenantId: active.id, userId: owner.id, role: "owner" });
    const [service] = await db.insert(apiService).values({ tenantId: active.id, name: "api" }).returning();
    await db.insert(ingestKey).values({
      apiServiceId: service!.id,
      tenantId: active.id,
      prefix: "opertest",
      keyHash: Buffer.alloc(32, 1),
      createdBy: owner.id,
    });

    const all = await listTenants(operator);
    expect(all.find((t) => t.id === active.id)).toMatchObject({
      status: "active",
      members: 1,
      sites: 0,
      services: 1,
      activeKeys: 1,
    });
    expect(all.find((t) => t.id === removed.id)).toMatchObject({ status: "removed", members: 0 });
  });

  it("details the tenant without exposing the hash of the keys", async () => {
    const t = await createTenant();
    const owner = await createUser();
    await db.insert(tenantMember).values({ tenantId: t.id, userId: owner.id, role: "owner" });
    const [service] = await db.insert(apiService).values({ tenantId: t.id, name: "detail-api" }).returning();
    await db.insert(ingestKey).values({
      apiServiceId: service!.id,
      tenantId: t.id,
      prefix: "detailkk",
      keyHash: Buffer.alloc(32, 2),
      createdBy: owner.id,
    });

    const detail = await getTenantDetail(operator, t.id);
    expect(detail!.members).toMatchObject([{ email: owner.email, role: "owner" }]);
    expect(detail!.services).toMatchObject([{ name: "detail-api", keys: [{ prefix: "detailkk" }] }]);
    expect(Object.keys(detail!.services[0]!.keys[0]!).sort()).toEqual([
      "createdAt",
      "lastUsedOn",
      "prefix",
      "revokedAt",
    ]);
    expect(await getTenantDetail(operator, randomUUID())).toBeNull();
    expect(await getTenantDetail(operator, "not-a-uuid")).toBeNull();
  });
});

describe("project removal and reactivation (#20)", () => {
  async function auditOf(tenantId: string) {
    return db.select().from(auditLog).where(eq(auditLog.tenantId, tenantId)).orderBy(auditLog.at);
  }

  it("removing stores status, who, when and reason, and records it in the audit_log", async () => {
    const t = await createTenant();
    const before = Date.now();

    expect(await removeTenant(operator, t.id, { reason: "  Not a Stellar project  " })).toBe("changed");

    const [row] = await db.select().from(tenant).where(eq(tenant.id, t.id));
    expect(row).toMatchObject({
      status: "removed",
      statusChangedBy: operator.userId,
      statusReason: "Not a Stellar project",
    });
    expect(row!.statusChangedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(await auditOf(t.id)).toMatchObject([
      {
        action: "tenant.removed",
        actorUserId: operator.userId,
        details: { from: "active", reason: "Not a Stellar project" },
      },
    ]);
  });

  it("removing requires a reason and limits its length, without storing anything", async () => {
    const t = await createTenant();
    for (const reason of ["", "  ", "no", "x".repeat(REASON_MAX + 1)]) {
      await expect(removeTenant(operator, t.id, { reason })).rejects.toBeInstanceOf(TenantStatusError);
    }
    const [row] = await db.select().from(tenant).where(eq(tenant.id, t.id));
    expect(row!.status).toBe("active");
    expect(await auditOf(t.id)).toEqual([]);
  });

  it("removing again changes nothing and does not duplicate the record, even with simultaneous requests", async () => {
    const t = await createTenant();
    const results = await Promise.all([
      removeTenant(operator, t.id, { reason: "first" }),
      removeTenant(operator, t.id, { reason: "second" }),
    ]);
    expect(results.sort()).toEqual(["changed", "unchanged"]);
    expect(await removeTenant(operator, t.id, { reason: "third" })).toBe("unchanged");
    expect(await auditOf(t.id)).toHaveLength(1);
  });

  it("reactivating goes back to active, clears the reason and records the note (D6)", async () => {
    const t = await createTenant();
    await removeTenant(operator, t.id, { reason: "Spam" });

    expect(await reactivateTenant(operator, t.id, { reason: "Removed by mistake" })).toBe("changed");

    const [row] = await db.select().from(tenant).where(eq(tenant.id, t.id));
    expect(row).toMatchObject({ status: "active", statusReason: null, statusChangedBy: operator.userId });
    expect((await auditOf(t.id)).map((a) => [a.action, a.details])).toEqual([
      ["tenant.removed", { from: "active", reason: "Spam" }],
      ["tenant.reactivated", { from: "removed", reason: "Removed by mistake" }],
    ]);
    // Without a note works too.
    await removeTenant(operator, t.id, { reason: "Spam again" });
    expect(await reactivateTenant(operator, t.id)).toBe("changed");
  });

  it("reactivating only works for a removed project", async () => {
    const active = await createTenant();
    expect(await reactivateTenant(operator, active.id)).toBe("unchanged");
    const [pending] = await db
      .insert(tenant)
      .values({ name: "Pending", slug: `${SLUG}${randomUUID()}`, status: "pending" })
      .returning();
    expect(await reactivateTenant(operator, pending!.id)).toBe("unchanged");
    expect(await auditOf(active.id)).toEqual([]);
    expect(await auditOf(pending!.id)).toEqual([]);
  });

  it("approving only works for a pending project: it becomes active and records who, when and the note (#49)", async () => {
    const t = await createTenant("pending");
    expect(await listPendingTenants(operator)).toEqual(expect.arrayContaining([expect.objectContaining({ id: t.id })]));

    expect(await approveTenant(operator, t.id, { reason: "Known Stellar team" })).toBe("changed");

    const [row] = await db.select().from(tenant).where(eq(tenant.id, t.id));
    expect(row).toMatchObject({ status: "active", statusReason: null, statusChangedBy: operator.userId });
    expect((await auditOf(t.id)).map((a) => [a.action, a.actorUserId, a.details])).toEqual([
      ["tenant.approved", operator.userId, { from: "pending", reason: "Known Stellar team" }],
    ]);
    expect((await listPendingTenants(operator)).map((p) => p.id)).not.toContain(t.id);
    // Approving again, or a project that is not pending, stores nothing.
    expect(await approveTenant(operator, t.id)).toBe("unchanged");
    const removed = await createTenant("removed");
    expect(await approveTenant(operator, removed.id)).toBe("unchanged");
    expect(await auditOf(removed.id)).toEqual([]);
  });

  it("rejecting requires a reason, becomes removed with the reason and can be reactivated (#49)", async () => {
    const t = await createTenant("pending");
    await expect(rejectTenant(operator, t.id, { reason: " " })).rejects.toBeInstanceOf(TenantStatusError);
    await expect(rejectTenant(operator, t.id, { reason: "x".repeat(REASON_MAX + 1) })).rejects.toBeInstanceOf(
      TenantStatusError,
    );
    expect((await db.select().from(tenant).where(eq(tenant.id, t.id)))[0]!.status).toBe("pending");

    expect(await rejectTenant(operator, t.id, { reason: "Not a Stellar project" })).toBe("changed");
    const [row] = await db.select().from(tenant).where(eq(tenant.id, t.id));
    expect(row).toMatchObject({
      status: "removed",
      statusReason: "Not a Stellar project",
      statusChangedBy: operator.userId,
    });
    expect((await auditOf(t.id)).map((a) => [a.action, a.actorUserId, a.details])).toEqual([
      ["tenant.rejected", operator.userId, { from: "pending", reason: "Not a Stellar project" }],
    ]);
    // Rejecting an active project does not work; reactivating the rejected one does (D6).
    const active = await createTenant();
    expect(await rejectTenant(operator, active.id, { reason: "Spam" })).toBe("unchanged");
    expect(await reactivateTenant(operator, t.id)).toBe("changed");
  });

  it("approve and reject: a nonexistent or invalid ID returns null", async () => {
    expect(await approveTenant(operator, randomUUID())).toBeNull();
    expect(await approveTenant(operator, "not-a-uuid")).toBeNull();
    expect(await rejectTenant(operator, randomUUID(), { reason: "Spam" })).toBeNull();
  });

  it("a nonexistent project or invalid ID returns null", async () => {
    expect(await removeTenant(operator, randomUUID(), { reason: "Spam" })).toBeNull();
    expect(await removeTenant(operator, "not-a-uuid", { reason: "Spam" })).toBeNull();
    expect(await reactivateTenant(operator, randomUUID())).toBeNull();
  });

  it("the detail shows who changed the status and the history, newest to oldest", async () => {
    const t = await createTenant();
    await removeTenant(operator, t.id, { reason: "Spam" });
    await reactivateTenant(operator, t.id, { reason: "Appeal accepted" });
    await removeTenant(operator, t.id, { reason: "Spam again" });

    const [op] = await db.select().from(user).where(eq(user.id, operator.userId));
    const detail = await getTenantDetail(operator, t.id);
    expect(detail!.tenant).toMatchObject({ status: "removed", statusChangedBy: op!.email, statusReason: "Spam again" });
    expect(detail!.statusHistory).toMatchObject([
      { action: "tenant.removed", actor: op!.email, reason: "Spam again" },
      { action: "tenant.reactivated", actor: op!.email, reason: "Appeal accepted" },
      { action: "tenant.removed", actor: op!.email, reason: "Spam" },
    ]);
  });
});
