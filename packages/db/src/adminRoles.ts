/**
 * Admin roles (decided 19 Dec 2026): users.admin_role is null, admin or super_admin. Only a super admin changes
 * anyone's role (never their own), there is always at least one super admin, and every change is logged with its
 * reason. Losing the role (removed, a ban, account deletion) takes the payment permissions with it, the way a ban
 * does (ADR 0013), and the place on the Contestly team. Every role change takes the payments-permissions lock first,
 * so it serialises with grants, bans and deletions, and the super admins it counts can't change under it.
 */
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import {
  CANNOT_CHANGE_OWN_ROLE, LAST_SUPER_ADMIN, ROLE_NOT_ALLOWED, SUPER_ADMIN_EMAILS_REASON, type AdminRole,
} from "@contestly/shared/adminRoles";
import { alias } from "drizzle-orm/pg-core";
import { db, type Tx } from "./client.js";
import { brandMembers, users, type User } from "./schema.js";
import { isConfigHolderAtFloor, lockPaymentPermissions, recordAdminAction, removePaymentPermissions, systemActorId } from "./admin.js";
import { platformBrandId } from "./platformBrand.js";

type Conn = Tx | typeof db;
const roleError = (statusCode: number, code: string, details?: Record<string, unknown>) => Object.assign(new Error(code), { statusCode, ...(details ? { details } : {}) });

/** Super admins who can act: live and unbanned. `except`: leave this person out (the one about to lose it). */
export async function superAdminCount(conn: Conn, except?: string): Promise<number> {
  const [{ n }] = await conn.select({ n: sql<number>`count(*)::int` }).from(users)
    .where(and(eq(users.adminRole, "super_admin"), isNull(users.deletedAt), isNull(users.bannedAt), except ? ne(users.id, except) : undefined));
  return n;
}

/** Whether losing this person (a ban, a deletion, a demotion) would leave no super admin. */
export async function isLastSuperAdmin(conn: Conn, u: Pick<User, "id" | "adminRole">): Promise<boolean> {
  return u.adminRole === "super_admin" && (await superAdminCount(conn, u.id)) === 0;
}

/** Why this account can't hold a role, or null: signed-up, live, unbanned people only. */
export function roleRefusal(u: User): string | null {
  if (u.isSystem) return "system";
  if (u.isBrand) return "brand";
  if (u.isGuest) return "guest";
  if (u.isSim) return "sim";
  if (u.deletedAt) return "deleted";
  if (u.bannedAt) return "banned";
  return null;
}

/**
 * What goes with a role when it goes (removed, a ban, a deletion), in the caller's transaction: the payment
 * permissions (logged as `permissionsAction`) and the place on the Contestly team (logged as contestly.team_remove).
 */
async function dropWithRole(tx: Tx, actorId: string, userId: string, reason: string, permissionsAction: string) {
  await removePaymentPermissions(tx, actorId, userId, reason, permissionsAction);
  await leaveContestlyTeam(tx, actorId, userId, reason);
}

/** Off the Contestly brand's team, logged; nothing if they weren't on it. */
export async function leaveContestlyTeam(tx: Tx, actorId: string, userId: string, reason: string) {
  const brandId = await platformBrandId(tx);
  if (!brandId) return;
  const gone = await tx.delete(brandMembers).where(and(eq(brandMembers.brandId, brandId), eq(brandMembers.userId, userId))).returning();
  if (!gone.length) return;
  await recordAdminAction(tx, { adminUserId: actorId, action: "contestly.team_remove", targetType: "user", targetId: userId, reason, before: { role: gone[0].role }, after: null });
}

/**
 * A super admin gives, changes or (null) removes someone's role. Refused: their own (cannot_change_own_role), an
 * account that can't hold one (role_not_allowed { why }), the last super admin's demotion or removal
 * (last_super_admin). The same role again changes nothing and logs nothing. Returns the role now held.
 */
export async function setAdminRole(actorId: string, userId: string, role: AdminRole | null, reason: string): Promise<AdminRole | null> {
  if (actorId === userId) throw roleError(409, CANNOT_CHANGE_OWN_ROLE);
  return db.transaction(async (tx) => {
    await lockPaymentPermissions(tx);
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
    if (!u) throw roleError(404, "not_found");
    if (u.adminRole === role) return role;
    // Taking a role away never needs the account to be fit for one (a banned admin's role can still go).
    const why = role ? roleRefusal(u) : null;
    if (why) throw roleError(409, ROLE_NOT_ALLOWED, { why });
    if (role !== "super_admin" && (await isLastSuperAdmin(tx, u))) throw roleError(409, LAST_SUPER_ADMIN);
    // Taking the role takes payments.config with it: never from one of the last holders (ADR 0013), as for a ban.
    if (!role && (await isConfigHolderAtFloor(tx, userId))) throw roleError(409, "config_holder_floor");
    await tx.update(users).set({ adminRole: role, adminRoleSince: role ? new Date() : null, adminRoleGrantedBy: role ? actorId : null }).where(eq(users.id, userId));
    await recordAdminAction(tx, { adminUserId: actorId, action: "admin.role", targetType: "user", targetId: userId, reason, before: { role: u.adminRole }, after: { role } });
    if (!role) await dropWithRole(tx, actorId, userId, reason, "payments.permissions_removed_with_role");
    return role;
  });
}

/**
 * A ban or an account deletion takes the role away in its transaction (which has taken the payments lock and
 * checked isLastSuperAdmin), logged as `action`, with what goes with it.
 */
export async function removeRoleIn(tx: Tx, actorId: string, u: User, reason: string, action: "admin.role_removed_by_ban" | "admin.role_removed_by_deletion") {
  const permissionsAction = action === "admin.role_removed_by_ban" ? "payments.permissions_removed_by_ban" : "payments.permissions_removed_by_deletion";
  if (u.adminRole) {
    await tx.update(users).set({ adminRole: null, adminRoleSince: null, adminRoleGrantedBy: null }).where(eq(users.id, u.id));
    await recordAdminAction(tx, { adminUserId: actorId, action, targetType: "user", targetId: u.id, reason, before: { role: u.adminRole }, after: { role: null } });
  }
  await dropWithRole(tx, actorId, u.id, reason, permissionsAction);
}

/** GET /admin/admins: everyone with a role, super admins first, then by when they got it. */
export async function listAdmins() {
  const granter = alias(users, "granter");
  const rows = await db.select({ u: users, granter: { id: granter.id, handle: granter.handle, displayName: granter.displayName } })
    .from(users).leftJoin(granter, eq(granter.id, users.adminRoleGrantedBy))
    .where(and(isNotNull(users.adminRole), isNull(users.deletedAt)))
    .orderBy(sql`${users.adminRole} = 'super_admin' desc`, asc(users.adminRoleSince), asc(users.handle));
  const brandId = await platformBrandId(db);
  const team = new Set(brandId && rows.length ? (await db.select({ id: brandMembers.userId }).from(brandMembers)
    .where(and(eq(brandMembers.brandId, brandId), inArray(brandMembers.userId, rows.map((r) => r.u.id))))).map((m) => m.id) : []);
  return {
    admins: rows.map(({ u, granter: grantedBy }) => ({
      id: u.id, handle: u.handle, displayName: u.displayName, avatarEmoji: u.avatarEmoji, role: u.adminRole!,
      since: u.adminRoleSince?.toISOString() ?? null, grantedBy, contestlyTeam: team.has(u.id),
    })),
    superAdminCount: await superAdminCount(db),
  };
}

// ---- SUPER_ADMIN_EMAILS -------------------------------------------------------------------------------

/** Comma-separated in SUPER_ADMIN_EMAILS: an account with one of these verified emails is a super admin. */
export const superAdminEmails = (env: NodeJS.ProcessEnv = process.env) =>
  new Set((env.SUPER_ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));

/**
 * Make these accounts super admins, in the caller's transaction (grant only; nothing is ever taken away here),
 * each logged as the system with the reason SUPER_ADMIN_EMAILS. People who can't hold a role are skipped.
 */
export async function grantSuperAdminsIn(tx: Tx, where: SQL): Promise<string[]> {
  const found = await tx.select().from(users).where(and(where, isNotNull(users.emailVerifiedAt))).for("update");
  const granted: string[] = [];
  for (const u of found) {
    if (u.adminRole === "super_admin" || roleRefusal(u)) continue;
    await tx.update(users).set({ adminRole: "super_admin", adminRoleSince: new Date(), adminRoleGrantedBy: null }).where(eq(users.id, u.id));
    await recordAdminAction(tx, { adminUserId: await systemActorId(tx), action: "admin.role", targetType: "user", targetId: u.id, reason: SUPER_ADMIN_EMAILS_REASON, before: { role: u.adminRole }, after: { role: "super_admin" } });
    granted.push(u.id);
  }
  return granted;
}

/** At start-up: accounts whose verified email is in SUPER_ADMIN_EMAILS become super admins. Returns how many changed. */
export async function grantConfiguredSuperAdmins(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const emails = [...superAdminEmails(env)];
  if (!emails.length) return 0;
  return db.transaction(async (tx) => {
    await lockPaymentPermissions(tx);
    return (await grantSuperAdminsIn(tx, inArray(users.email, emails))).length;
  });
}
