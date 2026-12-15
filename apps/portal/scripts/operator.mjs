// SCF operator admin command (#19, E2 spec, D2 and D3; invites in ADR 0017).
// Only people with access to the server (and the database) create, invite,
// promote or demote operators; the portal has no screen for it, so an operator
// cannot make other operators.
//
// Usage:
//   pnpm operator:invite                         # disabled in this version, see below
//   pnpm operator:uninvite --email person@example.org
//   pnpm operator:list
//   read -rs OPERATOR_PASSWORD && export OPERATOR_PASSWORD
//   pnpm operator:create  --email scf@example.org --name "Name"
//   pnpm operator:promote --email person@example.org
//   pnpm operator:demote  --email person@example.org
//   pnpm operator:erase-project --slug <slug> [--owner-account] [--yes]
//
// - invite: DISABLED while the portal has no /invite/<token> page (it is public
//   and read-only since #186); the command refuses and sends nothing. Use
//   create instead. What it does when enabled:
//   emails a link valid for 3 days and usable once; the invited person
//   picks a name and password at /invite/<token> and gets an operator account.
//   Needs SMTP_URL, PORTAL_URL (or BETTER_AUTH_URL; e.g. https://stellytics.xyz)
//   and optionally MAIL_FROM. In production, run it inside the portal container
//   with operator.sh at the repository root, which already has all of them. A new invite
//   to the same email replaces the previous one.
// - uninvite: deletes the pending invite of an email.
// - list: operators and pending invites.
// - create: new account, email already verified. Password in OPERATOR_PASSWORD.
// - promote: existing account that is not a tenant member (D2: an operator has
//   no project; someone from the SCF with a project uses two accounts).
// - demote: turns the operator back into a regular user.
// - erase-project: erases what a project collected, the same as "Erase project
//   data" in the portal (src/lib/data/erasure.ts, #154): its sites in Umami,
//   the site, service and key rows, the API metrics and the web aggregates
//   (these by the cascade from the site rows); the project row stays,
//   marked as removed. With --owner-account it also deletes the account of the
//   project's owner, as the owner's own "delete my account" does. Without
//   --yes it only shows what would be erased. It exists to erase again after a
//   restore to a point in time brought the data back
//   (docs/runbooks/backup-and-restore.md); it cannot be undone. Needs
//   UMAMI_URL and UMAMI_API_KEY when the project has sites (the portal
//   container has both).
// Every change goes to audit_log (null actor = script). Promote and demote end
// the account's sessions, so the new role applies on the next request.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { hashPassword } from "better-auth/crypto";
import { createTransport } from "nodemailer";
import postgres from "postgres";

const INVITE_DAYS = 3;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const COMMANDS = ["invite", "uninvite", "list", "create", "promote", "demote", "erase-project"];
// Same marker as the trigger in drizzle/0009_erasure.sql and ANONYMIZED_ACTOR
// in src/lib/data/erasure.ts.
const ANONYMIZED_ACTOR = "[erased]";

const [command, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    email: { type: "string" },
    name: { type: "string" },
    slug: { type: "string" },
    "owner-account": { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
  },
});

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Usage error inside the transaction: rolls everything back and shows only the message.
class Refused extends Error {}

if (!COMMANDS.includes(command)) fail(`Use: operator.mjs ${COMMANDS.join("|")} [--email ...]`);

// The invite link points to /invite/<token>, a page this version of the portal
// does not have. Sending it would email a dead link, so the command refuses
// before asking anything. Turn it back on together with that page.
const INVITES_ENABLED = false;
if (command === "invite" && !INVITES_ENABLED) {
  fail(
    "Invites are disabled in this version: the portal has no page to accept them. " +
      "Nothing was sent. Create the account with `create --email ... --name ...` (password in OPERATOR_PASSWORD).",
  );
}

// Asks the email twice. Lines come from the terminal or, without one, from stdin.
async function askEmail() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (question) => {
    process.stdout.write(question);
    const { value, done } = await lines.next();
    return done ? "" : value;
  };
  try {
    const first = (await ask("Email of the new operator: ")).trim().toLowerCase();
    const second = (await ask("Type the email again: ")).trim().toLowerCase();
    if (first !== second) fail("The emails don't match. Nothing was sent.");
    return first;
  } finally {
    rl.close();
  }
}

let email = values.email?.trim().toLowerCase();
if (command === "invite" && !email) email = await askEmail();
if (command === "erase-project") {
  if (!values.slug?.trim()) fail("Give --slug.");
} else if (command !== "list") {
  if (!email) fail("Give --email.");
  if (!EMAIL_PATTERN.test(email)) fail(`Invalid email: ${email}`);
}

// Checked before connecting, so a missing setting changes nothing.
let portalUrl;
if (command === "invite") {
  if (!process.env.SMTP_URL) fail("Set SMTP_URL (the portal's SMTP, e.g. smtps://user:password@host:465).");
  // Inside the portal container BETTER_AUTH_URL already holds the public address.
  const base = process.env.PORTAL_URL || process.env.BETTER_AUTH_URL;
  if (!base) fail("Set PORTAL_URL (the portal's public address, e.g. https://stellytics.xyz).");
  portalUrl = base.replace(/\/+$/, "");
}

const sql = postgres(process.env.DATABASE_URL ?? "postgresql://stellytics:stellytics@localhost:5432/stellytics", {
  max: 1,
  onnotice: () => {},
});

async function audit(tx, action, details) {
  await tx`insert into audit_log (actor_user_id, action, details)
           values (null, ${action}, ${sql.json(details)})`;
}

// Expired invites only matter until someone looks: they hold an email and no longer work.
async function purgeExpired(tx) {
  await tx`delete from operator_invite where expires_at <= now()`;
}

// Deletes a site in Umami; 404 counts as success, so that repeating an erasure
// that stopped halfway completes (same rule as src/lib/umami/purge.ts). The
// message carries neither the response body nor the key.
async function deleteUmamiWebsite(umamiWebsiteId) {
  const base = process.env.UMAMI_URL.replace(/\/+$/, "");
  let response;
  try {
    response = await fetch(`${base}/api/websites/${umamiWebsiteId}`, {
      method: "DELETE",
      headers: { accept: "application/json", authorization: `Bearer ${process.env.UMAMI_API_KEY}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Refused(`Umami did not answer (${error.name}). Nothing was erased in the database; run it again.`);
  }
  if (!response.ok && response.status !== 404) {
    throw new Refused(`Umami answered ${response.status}. Nothing was erased in the database; run it again.`);
  }
}

function inviteEmail(url, expiresAt) {
  return {
    subject: "You're invited to be an SCF operator on stellytics",
    text: [
      "You were invited to be an SCF operator on stellytics. Operators see every project on the platform.",
      "",
      "To accept, open the link below and choose your name and password:",
      "",
      url,
      "",
      `The link works once and expires on ${expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC.`,
      "If you weren't expecting this, ignore this email.",
    ].join("\n"),
  };
}

try {
  if (command === "invite") {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token, "utf8").digest();
    let expiresAt;
    await sql.begin(async (tx) => {
      await purgeExpired(tx);
      const [found] = await tx`select role from "user" where email = ${email}`;
      if (found?.role === "operator") throw new Refused(`${email} is already an operator.`);
      if (found) throw new Refused(`${email} already has an account. Use operator:promote instead.`);
      // A new invite replaces the previous one; its link stops working.
      const [previous] = await tx`delete from operator_invite where email = ${email} returning id`;
      if (previous) await audit(tx, "operator.invite_revoked", { inviteId: previous.id });
      const [invite] = await tx`
        insert into operator_invite (email, token_hash, expires_at)
        values (${email}, ${tokenHash}, now() + make_interval(days => ${INVITE_DAYS}))
        returning id, expires_at`;
      expiresAt = invite.expires_at;
      await audit(tx, "operator.invited", { inviteId: invite.id });
      // Sent inside the transaction: if the email fails, no invite is left behind.
      const transport = createTransport(process.env.SMTP_URL);
      await transport.sendMail({
        from: process.env.MAIL_FROM ?? "stellytics <no-reply@stellytics.localhost>",
        to: email,
        ...inviteEmail(`${portalUrl}/invite/${token}`, expiresAt),
      });
    });
    console.log(`Invite sent to ${email}. It expires on ${expiresAt.toISOString()}.`);
  } else if (command === "uninvite") {
    await sql.begin(async (tx) => {
      await purgeExpired(tx);
      const [deleted] = await tx`delete from operator_invite where email = ${email} returning id`;
      if (!deleted) throw new Refused(`No pending invite for ${email}.`);
      await audit(tx, "operator.invite_revoked", { inviteId: deleted.id });
    });
    console.log(`Invite for ${email} revoked.`);
  } else if (command === "list") {
    await sql`delete from operator_invite where expires_at <= now()`;
    const operators = await sql`select email, name, created_at from "user" where role = 'operator' order by created_at`;
    const invites = await sql`select email, expires_at from operator_invite order by created_at`;
    console.log(`Operators (${operators.length}):`);
    for (const o of operators) console.log(`  ${o.email}  ${o.name}  since ${o.created_at.toISOString().slice(0, 10)}`);
    console.log(`Pending invites (${invites.length}):`);
    for (const i of invites) console.log(`  ${i.email}  expires ${i.expires_at.toISOString()}`);
  } else if (command === "erase-project") {
    const slug = values.slug.trim();
    const [project] = await sql`select id, name, slug, status from tenant where slug = ${slug}`;
    if (!project) throw new Refused(`No project with the slug ${slug}.`);
    const sites = await sql`select umami_website_id from site where tenant_id = ${project.id}`;
    const [counts] = await sql`
      select (select count(*) from api_service where tenant_id = ${project.id})::int as services,
             (select count(*) from ingest_key where tenant_id = ${project.id})::int as keys`;
    let owner;
    if (values["owner-account"]) {
      [owner] = await sql`
        select u.id from "user" u join tenant_member m on m.user_id = u.id
        where m.tenant_id = ${project.id} and m.role = 'owner'`;
      if (!owner) throw new Refused(`The project ${slug} has no owner account. Run it without --owner-account.`);
    }
    console.log(`Project ${project.name} (${project.slug}), status ${project.status}:`);
    console.log(`  ${sites.length} site(s) with everything they collected in Umami`);
    console.log(`  ${counts.services} API service(s), ${counts.keys} ingest key(s), all API metrics and all web statistics`);
    if (owner) console.log("  the owner's account (sessions, password and membership)");
    if (!values.yes) {
      console.log("Nothing was erased. This cannot be undone; run it again with --yes to erase.");
    } else {
      if (sites.length > 0 && !(process.env.UMAMI_URL && process.env.UMAMI_API_KEY)) {
        throw new Refused("Set UMAMI_URL and UMAMI_API_KEY: the project has sites to delete in Umami. Nothing was erased.");
      }
      // Umami first, as in erasure.ts: if the database part fails, repeating completes.
      for (const row of sites) await deleteUmamiWebsite(row.umami_website_id);
      await sql.begin(async (tx) => {
        // The key references the service: it goes first.
        await tx`delete from ingest_key where tenant_id = ${project.id}`;
        await tx`delete from api_service where tenant_id = ${project.id}`;
        await tx`delete from site where tenant_id = ${project.id}`;
        await tx`select api_metric_purge_tenant(${project.id}::uuid)`;
        if (project.status !== "removed") {
          await tx`update tenant set status = 'removed', status_changed_at = clock_timestamp(),
                     status_changed_by = null, status_reason = 'Project data erased by the administration script.'
                   where id = ${project.id}`;
        }
        await tx`insert into audit_log (at, actor_user_id, action, tenant_id, details)
                 values (clock_timestamp(), null, 'tenant.purged', ${project.id}, ${sql.json({ sites: sites.length })})`;
        if (owner) {
          // Same steps as deleteOwnAccount: read keys the user created, the
          // record, the anonymization of their actions and the user row
          // (session, account and tenant_member go by cascade).
          await tx`delete from operator_api_key where created_by = ${owner.id}`;
          await tx`insert into audit_log (at, actor_user_id, action, tenant_id, details)
                   values (clock_timestamp(), ${ANONYMIZED_ACTOR}, 'account.deleted', ${project.id},
                           ${sql.json({ sites: sites.length })})`;
          await tx`update audit_log set actor_user_id = ${ANONYMIZED_ACTOR} where actor_user_id = ${owner.id}`;
          await tx`delete from "user" where id = ${owner.id}`;
        }
      });
      console.log(`Project ${project.slug} erased${owner ? ", with the owner's account" : ""}.`);
    }
  } else if (command === "create") {
    const password = process.env.OPERATOR_PASSWORD;
    if (!values.name || !password) throw new Refused("Give --name, and the password in OPERATOR_PASSWORD.");
    if (password.length < 12) throw new Refused("The password needs at least 12 characters.");
    const userId = randomUUID();
    const hash = await hashPassword(password);
    await sql.begin(async (tx) => {
      await tx`insert into "user" (id, name, email, email_verified, role)
               values (${userId}, ${values.name}, ${email}, true, 'operator')`;
      await tx`insert into account (id, account_id, provider_id, user_id, password)
               values (${randomUUID()}, ${userId}, 'credential', ${userId}, ${hash})`;
      // A pending invite for this email no longer makes sense.
      await tx`delete from operator_invite where email = ${email}`;
      await audit(tx, "operator.created", { userId });
    });
    console.log(`Operator ${email} created.`);
  } else {
    await sql.begin(async (tx) => {
      const [found] = await tx`select id, role from "user" where email = ${email} for update`;
      if (!found) throw new Refused(`No account with the email ${email}.`);
      if (command === "promote") {
        if (found.role === "operator") throw new Refused(`${email} is already an operator.`);
        const [member] = await tx`select 1 from tenant_member where user_id = ${found.id}`;
        if (member) throw new Refused(`${email} is a project member and cannot be an operator (D2). Use another account.`);
        await tx`update "user" set role = 'operator', updated_at = now() where id = ${found.id}`;
        await audit(tx, "operator.promoted", { userId: found.id });
      } else {
        if (found.role !== "operator") throw new Refused(`${email} is not an operator.`);
        await tx`update "user" set role = 'tenant', updated_at = now() where id = ${found.id}`;
        await audit(tx, "operator.demoted", { userId: found.id });
      }
      await tx`delete from session where user_id = ${found.id}`;
    });
    console.log(command === "promote" ? `${email} is now an operator.` : `${email} is no longer an operator.`);
  }
} catch (error) {
  process.exitCode = 1;
  // Never the password, the hash or the invite token in the message.
  if (error instanceof Refused) console.error(error.message);
  else if (error.code === "23505") console.error("Failed: an account with this email already exists.");
  else if (command === "invite" && error.code && /^E[A-Z]+$/.test(error.code)) {
    console.error(`Failed to send the email (${error.code}). No invite was created.`);
  } else console.error(`Failed: ${error.message}`);
} finally {
  await sql.end();
}
