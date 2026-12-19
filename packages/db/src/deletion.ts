/**
 * Deleting an account (ADR 0010) is a soft delete: nothing is erased that could trace the account. The
 * row, its id, the ledger, chat lines, voice notes and results stay; what identified the person moves to
 * the archive columns, the live fields become the deleted placeholders, and the identities are disabled
 * so no session reaches it again. Its corner is archived. Follows and crew invites that would keep showing it to people move to
 * their archive tables; pending party invites are dismissed; Climb prizes not yet paid are voided (each
 * logged) and a run in progress ends as abandoned. Crew hand-over and the Firebase user are the API's part.
 */
import { and, eq, inArray, isNotNull, isNull, lt, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { DELETED_AVATAR_EMOJI, DELETED_DISPLAY_NAME, DELETED_HANDLE_PREFIX, PAYOUT_OPEN_STATUSES, leaveWindow, normaliseEmail, type BlockingParty, type DeletionBlocker } from "@contestly/shared";
import { db, type Tx } from "./client.js";
import {
  archivedCrewInvites, archivedFollows, brandMembers, climbAwards, climbRuns, corners, crewInvites, follows, ledgerAccounts, nudges, parties, partyInvites, partyPlayers, payouts, userIdentities, users, type User,
} from "./schema.js";
import * as ledger from "./ledger.js";
import { publiclyHostedBy } from "./host.js";
import { leaveBrandsOnDelete } from "./brands/team.js";
import { heldPrizeKobo } from "./templates/heldPrizes.js";
import { removeDevicesOf } from "./nudges/devices.js";
import { deleteHostContent } from "./hostBank.js";
import { isConfigHolderAtFloor, recordAdminAction, systemActorId } from "./admin.js";
import { isLastSuperAdmin, removeRoleIn } from "./adminRoles.js";

type Conn = Tx | typeof db;

/** A party that hasn't finished or been cancelled. */
const unfinished = inArray(parties.status, ["open", "live"]);

/** What stops a delete right now: cash in the wallet, a withdrawal not yet final, an unfinished party, money owed, an open payment issue, or being one of the last payments admins. */
export async function deletionBlockers(conn: Conn, userId: string): Promise<DeletionBlocker[]> {
  const [[cash], [withdrawing], [seated], [hosting]] = await Promise.all([
    conn.select({ balance: ledgerAccounts.balanceKobo }).from(ledgerAccounts).where(and(eq(ledgerAccounts.userId, userId), eq(ledgerAccounts.kind, "cash"))),
    conn.select({ id: payouts.id }).from(payouts).where(and(eq(payouts.userId, userId), inArray(payouts.status, [...PAYOUT_OPEN_STATUSES]))).limit(1),
    conn.select({ id: parties.id }).from(partyPlayers).innerJoin(parties, eq(parties.id, partyPlayers.partyId)).where(and(eq(partyPlayers.userId, userId), unfinished)).limit(1),
    conn.select({ id: parties.id }).from(parties).where(and(publiclyHostedBy(userId), unfinished)).limit(1),
  ]);
  const blockers: DeletionBlocker[] = [];
  if ((cash?.balance ?? 0) > 0) blockers.push("cash_balance");
  if (withdrawing) blockers.push("withdrawal_in_progress");
  if (seated || hosting) blockers.push("active_party");
  // Payments (ADR 0013): money owed, or a duplicate payout not yet settled, stays with the account.
  const issues = await ledger.paymentIssues(conn, userId);
  if (issues.owedKobo > 0) blockers.push("amount_owed");
  if (issues.openContradiction || issues.heldKobo !== 0) blockers.push("payment_issue");
  // A party prize held for an admin (ADR 0015) is decided before the account can go.
  if ((await heldPrizeKobo(conn, userId)) > 0) blockers.push("payment_issue");
  // One of the last unbanned payments.config holders: the console would be left stuck (ADR 0013). The
  // delete takes the permissions lock first, so two holders can't both pass this.
  if (await isConfigHolderAtFloor(conn, userId)) blockers.push("config_holder_floor");
  // The owner of a live brand hands it over or deletes it first: a brand always has an owner (ADR 0017).
  const [owned] = await conn.select({ id: brandMembers.brandId }).from(brandMembers).innerJoin(users, eq(users.id, brandMembers.brandId))
    .where(and(eq(brandMembers.userId, userId), eq(brandMembers.role, "owner"), isNull(users.deletedAt))).limit(1);
  if (owned) blockers.push("owns_brand");
  // There is always a super admin (decided 19 Dec 2026); the delete counts them under the permissions lock too.
  const [me] = await conn.select({ id: users.id, adminRole: users.adminRole }).from(users).where(eq(users.id, userId));
  if (me && (await isLastSuperAdmin(conn, me))) blockers.push("last_super_admin");
  return blockers;
}

/**
 * The unfinished parties behind active_party, each with what the person can do: leave it (a seat outside
 * the lock), cancel it (theirs, still open; hosts can't leave), or wait (a seat inside the lock, or live).
 */
export async function blockingParties(conn: Conn, userId: string, now = new Date()): Promise<BlockingParty[]> {
  const [seated, hosted] = await Promise.all([
    conn.select({ p: parties }).from(partyPlayers).innerJoin(parties, eq(parties.id, partyPlayers.partyId)).where(and(eq(partyPlayers.userId, userId), unfinished)),
    conn.select().from(parties).where(and(publiclyHostedBy(userId), unfinished)),
  ]);
  const byId = new Map<string, BlockingParty>();
  for (const { p } of seated) byId.set(p.id, { id: p.id, title: p.title, startsAt: p.startsAt.toISOString(), action: leaveWindow(p, now) === "open" ? "leave" : "starts_soon" });
  for (const p of hosted) byId.set(p.id, { id: p.id, title: p.title, startsAt: p.startsAt.toISOString(), action: p.status === "open" ? "cancel" : "starts_soon" });
  return [...byId.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/** The live handle a deleted account takes: unique (its id) and reserved (handleSchema refuses the prefix). */
export const deletedHandle = (userId: string) => `${DELETED_HANDLE_PREFIX}${userId.replaceAll("-", "")}`;

export interface ArchiveResult {
  /** Firebase uids whose identities were disabled: the API disables those Firebase users. */
  firebaseUids: string[];
  forfeitedBonusKobo: number;
}

/** Why the system voided something on a delete, in admin_actions. */
const ACCOUNT_DELETED_REASON = "account_deleted";

/**
 * The database side of a delete, in the caller's transaction (which has locked the user row and checked
 * deletionBlockers). Idempotent in effect: the ledger key makes the forfeit post once.
 */
export async function archiveAccount(tx: Tx, user: User, reason: string | null, now = new Date()): Promise<ArchiveResult> {
  await tx.update(users).set({
    deletedAt: now, deletedReason: reason,
    archivedEmail: user.email, archivedHandle: user.handle, archivedDisplayName: user.displayName, archivedAvatarEmoji: user.avatarEmoji,
    archivedBio: user.bio, archivedPhone: user.phone, archivedPhoneHmac: user.phoneHmac, archivedEmailKey: user.email ? normaliseEmail(user.email) : null,
    email: null, handle: deletedHandle(user.id), displayName: DELETED_DISPLAY_NAME, avatarEmoji: DELETED_AVATAR_EMOJI, bio: null,
    phone: null, phoneHmac: null, interests: [], invitePartyId: null,
    // Demographics are cleared outright, never archived (ADR 0018 §9).
    gender: null, dateOfBirth: null, birthYear: null, state: null, dateOfBirthLockedAt: null,
  }).where(eq(users.id, user.id));

  const disabled = await tx.update(userIdentities).set({ disabledAt: now })
    .where(and(eq(userIdentities.userId, user.id), isNull(userIdentities.disabledAt))).returning();

  // Bonus coins aren't withdrawable and die with the account; posted, never by touching an entry.
  // Read under the lock it's posted under, so a bonus credit or charge committing meanwhile can't be missed.
  const { bonus } = await ledger.lockUserAccounts(tx, user.id);
  const forfeitedBonusKobo = Math.max(0, bonus.balanceKobo);
  if (forfeitedBonusKobo) {
    await ledger.post(tx, { userId: user.id, kind: "bonus", amountKobo: -forfeitedBonusKobo, type: "account_deleted_forfeit", refType: "user", refId: user.id, idempotencyKey: `account_deleted:${user.id}:bonus` });
  }

  await archiveFollows(tx, user.id, now);
  await archiveCrewInvites(tx, user.id, now);
  await tx.update(partyInvites).set({ status: "dismissed", respondedAt: now }).where(and(eq(partyInvites.inviteeId, user.id), eq(partyInvites.status, "pending")));
  // The admin role goes with the account, logged, and the Contestly team place with it (before the brand teams below).
  await removeRoleIn(tx, await systemActorId(tx), user, ACCOUNT_DELETED_REASON, "admin.role_removed_by_deletion");
  await leaveBrandsOnDelete(tx, user.id, now);
  // The question bank and own templates are the host's private working copies (ADR 0021): they go with the account.
  await deleteHostContent(tx, user.id);
  await voidUnpaidAwards(tx, user.id);
  await tx.update(climbRuns).set({ status: "abandoned", endedAt: now }).where(and(eq(climbRuns.userId, user.id), eq(climbRuns.status, "active")));
  // No more pushes to the account's devices; nudges still pending are withdrawn.
  await removeDevicesOf(tx, user.id);
  await tx.update(nudges).set({ status: "withdrawn", decidedAt: now }).where(and(eq(nudges.userId, user.id), eq(nudges.status, "pending")));

  return { firebaseUids: disabled.filter((i) => i.provider === "firebase").map((i) => i.externalId), forfeitedBonusKobo };
}

/**
 * The account's corner is archived (out of every live query; ADR 0012), and follows by the account or of its
 * corner move (same columns, plus when) to archived_follows.
 */
async function archiveFollows(tx: Tx, userId: string, now: Date) {
  const [corner] = await tx.update(corners).set({ archivedAt: now }).where(and(eq(corners.ownerUserId, userId), isNull(corners.archivedAt))).returning({ id: corners.id });
  const moved = await tx.delete(follows).where(or(eq(follows.followerId, userId), corner ? eq(follows.cornerId, corner.id) : undefined)).returning();
  if (moved.length) await tx.insert(archivedFollows).values(moved.map((f) => ({ ...f, archivedAt: now })));
}

/** Crew invites to or from the account, any status, moved to archived_crew_invites. */
async function archiveCrewInvites(tx: Tx, userId: string, now: Date) {
  const moved = await tx.delete(crewInvites).where(or(eq(crewInvites.inviteeId, userId), eq(crewInvites.inviterId, userId))).returning();
  if (moved.length) await tx.insert(archivedCrewInvites).values(moved.map((i) => ({ ...i, archivedAt: now })));
}

/** Weekly Climb prizes still pending, or approved and held unpaid, become void; each is logged as the system's action. */
async function voidUnpaidAwards(tx: Tx, userId: string) {
  const unpaid = await tx.select().from(climbAwards).where(and(eq(climbAwards.userId, userId), inArray(climbAwards.status, ["pending", "approved"]))).for("update");
  if (!unpaid.length) return;
  const ids = unpaid.map((a) => a.id);
  await tx.update(climbAwards).set({ status: "void" }).where(inArray(climbAwards.id, ids));
  const actor = await systemActorId(tx);
  for (const a of unpaid) {
    await recordAdminAction(tx, {
      adminUserId: actor, action: "climb.award_void", targetType: "user", targetId: userId, reason: ACCOUNT_DELETED_REASON,
      before: { awardId: a.id, status: a.status }, after: { awardId: a.id, status: "void" },
    });
  }
}

/**
 * The retention job: deleted accounts older than `before` lose their archived personal fields (email,
 * phone and its hash, name, face, bio, About you answers). The row, its id, the handle it had and the
 * ledger stay. Returns how many were cleared. An account that still has a payment issue (hasPaymentIssue:
 * money owed, money held, a contradiction still open) keeps them: they're how a new account with the same
 * email or phone is matched to the debt (ADR 0013). It's cleared on a later run once the issue is gone.
 */
export async function clearExpiredArchives(before: Date): Promise<number> {
  const rows = await db.update(users).set({
    archivedEmail: null, archivedEmailKey: null, archivedPhone: null, archivedPhoneHmac: null, archivedDisplayName: null, archivedAvatarEmoji: null, archivedBio: null,
    aboutAnswers: null, archiveClearedAt: sql`now()`,
  }).where(and(isNotNull(users.deletedAt), lt(users.deletedAt, before), isNull(users.archiveClearedAt), sql`not ${hasPaymentIssue(users.id)}`)).returning({ id: users.id });
  return rows.length;
}

/**
 * The one rule for a deleted account's payment issue (ADR 0013): money owed (payout_owed below zero), money
 * held, or a contradiction still open. A contradiction resolved and fully repaid, or dissolved, is no issue.
 * It decides both what keeps a deleted account's archive past retention and what blocks a new account
 * matched to it from withdrawing (linkedIssueAccounts in payments), so the two never disagree.
 */
export const hasPaymentIssue = (userId: SQL | AnyColumn) => sql`(
  exists (select 1 from ledger_accounts a where a.scope = ${userId}::text and ((a.kind = 'payout_owed' and a.balance_kobo < 0) or (a.kind = 'contradiction_hold' and a.balance_kobo <> 0)))
  or exists (select 1 from payout_contradictions c where c.user_id = ${userId} and c.status in ('open', 'awaiting_second_admin'))
)`;

/** hasPaymentIssue for one account. */
export async function accountHasPaymentIssue(conn: Conn, userId: string): Promise<boolean> {
  const [row] = await conn.execute<{ issue: boolean }>(sql`select ${hasPaymentIssue(sql`${userId}::uuid`)} as issue`);
  return row.issue;
}
