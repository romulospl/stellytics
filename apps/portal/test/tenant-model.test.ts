// Integration test of the tenant model (#16) against a real Postgres
// (DATABASE_URL). Requires the roles stellytics_ingest and stellytics_collector
// (infra/compose/postgres/init/02-ingest-roles.sh).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, sql } from "@/lib/db";
import { runMigrations } from "@/lib/db/migrate";
import { apiService, ingestKey, site, tenant, tenantMember, user } from "@/lib/db/schema";
import { asRole } from "./helpers/as-role";

const DOMAIN = "@tenant-test.stellytics.invalid";
const SLUG = "tenant-test-";

// 8-character prefix in lowercase base32, like the one from #59.
function randomPrefix() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return Array.from(randomBytes(8), (b) => alphabet[b % 32]).join("");
}

async function createUser() {
  const id = randomUUID();
  await db.insert(user).values({ id, name: "Test", email: `${id}${DOMAIN}`, emailVerified: true });
  return id;
}

async function createTenant(status: "active" | "removed" = "active") {
  const [row] = await db
    .insert(tenant)
    .values({ name: "Test project", slug: `${SLUG}${randomUUID()}`, status })
    .returning();
  return row!;
}

async function createService(tenantId: string) {
  const [row] = await db.insert(apiService).values({ tenantId, name: "api" }).returning();
  return row!;
}

async function createKey(serviceId: string, tenantId: string, createdBy: string) {
  const prefix = randomPrefix();
  const keyHash = createHash("sha256").update(`ntf_${prefix}_secret`).digest();
  await db.insert(ingestKey).values({ apiServiceId: serviceId, tenantId, prefix, keyHash, createdBy });
  return prefix;
}

async function cleanup() {
  const tenants = await db.select({ id: tenant.id }).from(tenant).where(like(tenant.slug, `${SLUG}%`));
  const ids = tenants.map((t) => t.id);
  if (ids.length > 0) {
    await db.delete(ingestKey).where(inArray(ingestKey.tenantId, ids));
    await db.delete(apiService).where(inArray(apiService.tenantId, ids));
    await db.delete(site).where(inArray(site.tenantId, ids));
    await db.delete(tenantMember).where(inArray(tenantMember.tenantId, ids));
    await db.delete(tenant).where(inArray(tenant.id, ids));
  }
  await db.delete(user).where(like(user.email, `%${DOMAIN}`));
}

let userId: string;

beforeAll(async () => {
  await runMigrations();
  await cleanup();
  userId = await createUser();
});

afterAll(async () => {
  await cleanup();
  await sql.end();
});

describe("tenant model", () => {
  it("creates the tenant active by default and accepts the three statuses", async () => {
    const created = await createTenant();
    expect(created.status).toBe("active");
    expect(created.statusChangedBy).toBeNull();

    for (const status of ["removed", "pending", "active"] as const) {
      await db.update(tenant).set({ status }).where(eq(tenant.id, created.id));
    }
    await expect(
      sql`update tenant set status = 'deleted' where id = ${created.id}`,
    ).rejects.toThrow();
  });

  it("a user belongs to a single tenant (D1)", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const member = await createUser();
    await db.insert(tenantMember).values({ tenantId: a.id, userId: member, role: "owner" });
    await expect(
      db.insert(tenantMember).values({ tenantId: b.id, userId: member }),
    ).rejects.toThrow();
  });

  it("the site domain is unique per tenant", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const values = { name: "Site", domain: "example.org" };
    await db.insert(site).values({ ...values, tenantId: a.id, umamiWebsiteId: randomUUID() });
    await db.insert(site).values({ ...values, tenantId: b.id, umamiWebsiteId: randomUUID() });
    await expect(
      db.insert(site).values({ ...values, tenantId: a.id, umamiWebsiteId: randomUUID() }),
    ).rejects.toThrow();
  });

  it("the ingest key must belong to the same tenant as the service", async () => {
    const a = await createTenant();
    const b = await createTenant();
    const serviceOfA = await createService(a.id);
    await createKey(serviceOfA.id, a.id, userId);
    await expect(createKey(serviceOfA.id, b.id, userId)).rejects.toThrow();
  });

  it("rejects a malformed prefix and a hash that is not SHA-256", async () => {
    const a = await createTenant();
    const service = await createService(a.id);
    const base = { apiServiceId: service.id, tenantId: a.id, createdBy: userId };
    await expect(
      db.insert(ingestKey).values({ ...base, prefix: "NOT-B32!", keyHash: randomBytes(32) }),
    ).rejects.toThrow();
    await expect(
      db.insert(ingestKey).values({ ...base, prefix: randomPrefix(), keyHash: randomBytes(16) }),
    ).rejects.toThrow();
  });

  it("audit_log is insert-only", async () => {
    await expect(
      sql.begin(async (tx) => {
        await tx`insert into audit_log (action) values ('test.append_only')`;
        await tx`update audit_log set action = 'changed' where action = 'test.append_only'`;
      }),
    ).rejects.toThrow(/is insert-only/);
    await expect(
      sql.begin(async (tx) => {
        await tx`insert into audit_log (action) values ('test.append_only')`;
        await tx`delete from audit_log where action = 'test.append_only'`;
      }),
    ).rejects.toThrow(/is insert-only/);
  });
});

describe("ingestion views (D4)", () => {
  it("ingest_site accepts only a non-archived site of an active tenant", async () => {
    const active = await createTenant();
    const removed = await createTenant("removed");
    const live = randomUUID();
    const archived = randomUUID();
    const ofRemoved = randomUUID();
    await db.insert(site).values([
      { tenantId: active.id, name: "Live", domain: "live.example", umamiWebsiteId: live },
      {
        tenantId: active.id,
        name: "Old",
        domain: "old.example",
        umamiWebsiteId: archived,
        archivedAt: new Date(),
      },
      { tenantId: removed.id, name: "Gone", domain: "gone.example", umamiWebsiteId: ofRemoved },
    ]);

    const rows = await asRole<{ umami_website_id: string; accepts_ingest: boolean }>(
      "stellytics_ingest",
      `select umami_website_id, accepts_ingest from ingest_site
       where umami_website_id in ('${live}', '${archived}', '${ofRemoved}')`,
    );
    const accepts = Object.fromEntries(rows.map((r) => [r.umami_website_id, r.accepts_ingest]));
    expect(accepts).toEqual({ [live]: true, [archived]: false, [ofRemoved]: false });
  });

  it("ingest_key_active shows only valid keys, with tenant and service", async () => {
    const active = await createTenant();
    const removed = await createTenant("removed");
    const service = await createService(active.id);
    const valid = await createKey(service.id, active.id, userId);
    const revoked = await createKey(service.id, active.id, userId);
    await db.update(ingestKey).set({ revokedAt: new Date() }).where(eq(ingestKey.prefix, revoked));
    const serviceOfRemoved = await createService(removed.id);
    const ofRemoved = await createKey(serviceOfRemoved.id, removed.id, userId);

    const rows = await asRole<{ prefix: string; tenant_id: string; service_name: string }>(
      "stellytics_collector",
      `select prefix, tenant_id, service_name from ingest_key_active
       where prefix in ('${valid}', '${revoked}', '${ofRemoved}')`,
    );
    expect(rows).toEqual([{ prefix: valid, tenant_id: active.id, service_name: "api" }]);
  });

  it("ingest_site also gives the domain, which the gateway compares with the Origin", async () => {
    const active = await createTenant();
    const website = randomUUID();
    await db.insert(site).values({ tenantId: active.id, name: "Live", domain: "origin.example", umamiWebsiteId: website });
    const rows = await asRole<{ domain: string }>(
      "stellytics_ingest",
      `select domain from ingest_site where umami_website_id = '${website}'`,
    );
    expect(rows).toEqual([{ domain: "origin.example" }]);
  });

  describe("visitor erasure requests (decision 0021)", () => {
    class Rollback extends Error {}
    // Runs the calls as the gateway's user and counts the rows as the owner, in
    // a transaction rolled back at the end.
    async function queued(calls: string[], before = ""): Promise<number> {
      let n = -1;
      await sql
        .begin(async (tx) => {
          if (before) await tx.unsafe(before);
          await tx.unsafe("SET LOCAL ROLE stellytics_ingest");
          for (const call of calls) await tx.unsafe(call);
          await tx.unsafe("RESET ROLE");
          const [row] = await tx.unsafe("select count(*)::int as n from visitor_erasure_request");
          n = row!.n as number;
          throw new Rollback();
        })
        .catch((error) => {
          if (!(error instanceof Rollback)) throw error;
        });
      return n;
    }
    const enqueue = (website: string, token = "token-a") =>
      `select visitor_erasure_enqueue('${website}', '${token}', '2026-12-15')`;

    it("the gateway adds a request once, for any registered site, even one that no longer accepts ingestion", async () => {
      const active = await createTenant();
      const removed = await createTenant("removed");
      const live = randomUUID();
      const gone = randomUUID();
      await db.insert(site).values([
        { tenantId: active.id, name: "Live", domain: "erase.example", umamiWebsiteId: live },
        { tenantId: removed.id, name: "Gone", domain: "erase-gone.example", umamiWebsiteId: gone },
      ]);
      const before = await queued([]);
      expect(await queued([enqueue(live), enqueue(live), enqueue(live, "token-b")])).toBe(before + 2);
      expect(await queued([enqueue(gone), enqueue(randomUUID())])).toBe(before + 1);
    });

    it("a flood stops at the cap", async () => {
      const active = await createTenant();
      const live = randomUUID();
      await db.insert(site).values({ tenantId: active.id, name: "Live", domain: "flood.example", umamiWebsiteId: live });
      const fill = `insert into visitor_erasure_request (umami_website_id, token, day)
        select '${live}', 'fill-' || n, '2026-12-15' from generate_series(1, 10000) n`;
      expect(await queued([enqueue(live)], fill)).toBe((await queued([], fill)));
    });

    it("the gateway's user cannot read, change or empty the queue, and the collector cannot add to it", async () => {
      const denied = [
        ["stellytics_ingest", "select 1 from visitor_erasure_request"],
        ["stellytics_ingest", "insert into visitor_erasure_request values (gen_random_uuid(), 'x', now())"],
        ["stellytics_ingest", "update visitor_erasure_request set token = 'y'"],
        ["stellytics_ingest", "delete from visitor_erasure_request"],
        ["stellytics_ingest", "truncate visitor_erasure_request"],
        ["stellytics_collector", `select visitor_erasure_enqueue(gen_random_uuid(), 'x', '2026-12-15')`],
      ] as const;
      for (const [role, query] of denied) {
        await expect(asRole(role, query), `${role}: ${query}`).rejects.toThrow(/permission denied/);
      }
    });
  });

  it("the ingestion users read neither the tables nor each other's view", async () => {
    const denied = [
      ["stellytics_ingest", 'select 1 from "user"'],
      ["stellytics_ingest", "select 1 from site"],
      ["stellytics_ingest", "select 1 from ingest_key_active"],
      ["stellytics_collector", "select 1 from ingest_key"],
      ["stellytics_collector", "select 1 from session"],
      ["stellytics_collector", "select 1 from ingest_site"],
    ] as const;
    for (const [role, query] of denied) {
      await expect(asRole(role, query), `${role}: ${query}`).rejects.toThrow(/permission denied/);
    }
  });
});
