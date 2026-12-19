/**
 * The admin console's writes: every one goes through here with its admin_actions row in the same
 * transaction (who, what, target, before, after, why). The log is append-only: nothing here or
 * anywhere updates or deletes it.
 */
import { and, count, desc, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { LAST_SUPER_ADMIN } from "@contestly/shared/adminRoles";
import { isLastSuperAdmin, removeRoleIn } from "./adminRoles.js";
import { db, type Tx } from "./client.js";
import { adminActions, adminPermissions, paymentPermissionGrants, users, type AdminActionRow, type User } from "./schema.js";
import { treasuryUserId } from "./ledger.js";

type Conn = Tx | typeof db;

export interface AdminActionInput {
  adminUserId: string;
  action: string;
  targetType: "user" | "party" | "question" | "config" | "alert" | "payout" | "topup" | "payment_finalization" | "payment_recon_item" | "invariant" | "corner" | "moderation_item" | "held_prize" | "brand";
  targetId: string;
  reason?: string | null;
  before?: unknown;
  after?: unknown;
}

/**
 * Who an admin_actions row names when the system acted on its own (no admin involved, e.g. voiding a
 * deleted account's unpaid prizes): the platform's system account, the one the ledger posts the rake to.
 */
export const systemActorId = (tx: Tx) => treasuryUserId(tx);

export async function recordAdminAction(conn: Conn, a: AdminActionInput): Promise<AdminActionRow> {
  const [row] = await conn.insert(adminActions).values({ ...a, reason: a.reason ?? null, before: a.before ?? null, after: a.after ?? null }).returning();
  return row;
}

/** The log, newest first, optionally for one target. */
export async function adminActionsFor(filter: { targetType?: string; targetId?: string; limit: number }) {
  const where: SQL[] = [];
  if (filter.targetType) where.push(eq(adminActions.targetType, filter.targetType));
  if (filter.targetId) where.push(eq(adminActions.targetId, filter.targetId));
  return db.select({ a: adminActions, admin: users }).from(adminActions).innerJoin(users, eq(users.id, adminActions.adminUserId))
    .where(where.length ? and(...where) : undefined).orderBy(desc(adminActions.createdAt)).limit(filter.limit);
}

const httpError = (statusCode: number, code: string) => Object.assign(new Error(code), { statusCode });
const banState = (u: User) => ({ bannedAt: u.bannedAt?.toISOString() ?? null, bannedUntil: u.bannedUntil?.toISOString() ?? null, banCategory: u.banCategory, banReason: u.banReason });

/** A ban (no end) or a suspension (until), and the reason category the banned screen names (ADR 0014). */
export interface BanTerms { until?: Date | null; category?: string | null }

/** Ban: the account can't sign in, join, host or play from now on. Admins can't ban themselves. */
export async function banUser(adminUserId: string, userId: string, reason: string, terms: BanTerms = {}): Promise<User> {
  return db.transaction((tx) => banUserIn(tx, adminUserId, userId, reason, terms));
}

/** The ban, in the caller's transaction (a payments admin's ban is confirmed by a second admin: packages/payments). */
export async function banUserIn(tx: Tx, adminUserId: string, userId: string, reason: string, terms: BanTerms = {}): Promise<User> {
  if (adminUserId === userId) throw httpError(409, "cannot_ban_self");
  await lockPaymentPermissions(tx);
  const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
  if (!u || u.isSystem) throw httpError(404, "not_found");
  const until = terms.until ?? null;
  // Already banned for good: nothing changes, nothing logged. A suspension can be lengthened, or made a ban.
  if (u.bannedAt && !u.bannedUntil) return u;
  if (u.bannedAt && u.bannedUntil && until && until <= u.bannedUntil) return u;
  // There is always a super admin who can act (decided 19 Dec 2026).
  if (!u.bannedAt && (await isLastSuperAdmin(tx, u))) throw httpError(409, LAST_SUPER_ADMIN);
  const [after] = await tx.update(users).set({ bannedAt: u.bannedAt ?? new Date(), bannedUntil: until, banReason: reason, banCategory: terms.category ?? "other" }).where(eq(users.id, userId)).returning();
  await recordAdminAction(tx, { adminUserId, action: until ? "user.suspend" : "user.ban", targetType: "user", targetId: userId, reason, before: banState(u), after: banState(after) });
  // The role goes, with the payment permissions and the Contestly team place; an unban gives none of them back.
  await removeRoleIn(tx, adminUserId, u, reason, "admin.role_removed_by_ban");
  return { ...after, adminRole: null, adminRoleSince: null, adminRoleGrantedBy: null };
}

/**
 * Serialises every change to who holds payments permissions (grants, revokes, bans, account deletion), so
 * two of them can't both count the same payments.config holders. Taken before the person's row.
 */
export const lockPaymentPermissions = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('payments_permissions'))`);

/** The fewest unbanned payments.config holders the console may have: every loosening confirm needs two (ADR 0013). */
export const CONFIG_HOLDER_FLOOR = 2;

/** payments.config held by admins who can still act: not deleted, not banned. One userId: just theirs (0 or 1). */
export async function configHolderCount(conn: Conn, userId?: string) {
  const [{ n }] = await conn.select({ n: count() }).from(adminPermissions).innerJoin(users, eq(users.id, adminPermissions.userId))
    .where(and(eq(adminPermissions.permission, "payments.config"), isNotNull(users.adminRole), isNull(users.deletedAt), isNull(users.bannedAt), userId ? eq(users.id, userId) : undefined));
  return Number(n);
}

/** Whether losing this admin would leave fewer than CONFIG_HOLDER_FLOOR config holders (what stops their account being deleted). */
export async function isConfigHolderAtFloor(conn: Conn, userId: string) {
  if (!(await configHolderCount(conn, userId))) return false;
  return (await configHolderCount(conn)) - 1 < CONFIG_HOLDER_FLOOR;
}

/**
 * A ban takes every payments permission away in its transaction, logged, and supersedes any grant or
 * revoke still waiting on the person. An unban gives nothing back: they return only through the
 * two-admin grant (ADR 0013).
 */
export async function removePaymentPermissions(tx: Tx, adminUserId: string, userId: string, reason: string, action = "payments.permissions_removed_by_ban") {
  const removed = await tx.delete(adminPermissions).where(eq(adminPermissions.userId, userId)).returning({ permission: adminPermissions.permission });
  const superseded = await tx.update(paymentPermissionGrants).set({ status: "superseded" })
    .where(and(eq(paymentPermissionGrants.userId, userId), eq(paymentPermissionGrants.status, "awaiting_second_admin"))).returning({ id: paymentPermissionGrants.id });
  if (!removed.length && !superseded.length) return;
  await recordAdminAction(tx, {
    adminUserId, action, targetType: "user", targetId: userId, reason,
    before: { permissions: removed.map((r) => r.permission).sort() }, after: { permissions: [], supersededGrants: superseded.map((g) => g.id) },
  });
}

/** Unban, or end a suspension early (unsuspend): the account and its wallet open again. Payments permissions don't come back (ADR 0013). */
export async function unbanUser(adminUserId: string, userId: string, reason: string): Promise<User> {
  return db.transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
    if (!u || u.isSystem) throw httpError(404, "not_found");
    if (!u.bannedAt) return u;
    const [after] = await tx.update(users).set({ bannedAt: null, bannedUntil: null, banReason: null, banCategory: null }).where(eq(users.id, userId)).returning();
    await recordAdminAction(tx, { adminUserId, action: u.bannedUntil ? "user.unsuspend" : "user.unban", targetType: "user", targetId: userId, reason, before: banState(u), after: banState(after) });
    return after;
  });
}
