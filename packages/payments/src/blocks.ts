/**
 * Withdrawal blocks (ADR 0022): reasons carried over from the old app that hold a person's withdrawals until two
 * admins clear them. migrate:legacy writes them; nothing here creates one. A block blocks until it's cleared:
 * asking to clear it (one admin with payments.finalize, with a reason) changes nothing by itself; a different admin
 * confirms. Neither may be the account holder. Every step is logged.
 */
import { and, count, desc, eq, lt, ne, type SQL } from "drizzle-orm";
import { db, moneyTransaction, recordAdminAction, withdrawalBlocks, type Tx, type WithdrawalBlock } from "@contestly/db";
import { OWN_TRANSACTION, SECOND_ADMIN_REQUIRED, WITHDRAWAL_BLOCK_STATUSES, type WithdrawalBlockSource, type WithdrawalBlockStatus, type WithdrawalBlockView } from "@contestly/shared";
import { lockPerson, paymentsError } from "./common.js";

const NOT_CLEARED = ne(withdrawalBlocks.status, "cleared");

export const withdrawalBlockView = (b: WithdrawalBlock): WithdrawalBlockView => ({
  id: b.id, userId: b.userId, source: b.source, requiredAction: b.requiredAction, note: b.note, ref: b.ref, status: b.status,
  clearReason: b.clearReason, clearRequestedBy: b.clearRequestedByUserId, clearRequestedAt: b.clearRequestedAt?.toISOString() ?? null,
  clearedBy: b.clearedByUserId, clearedAt: b.clearedAt?.toISOString() ?? null, createdAt: b.createdAt.toISOString(),
});

/** Whether any of this person's withdrawal blocks isn't cleared yet (withdrawContext asks; withdrawal_blocked). */
export async function hasWithdrawalBlock(conn: Tx | typeof db, userId: string): Promise<boolean> {
  const [row] = await conn.select({ id: withdrawalBlocks.id }).from(withdrawalBlocks).where(and(eq(withdrawalBlocks.userId, userId), NOT_CLEARED)).limit(1);
  return !!row;
}

export interface WithdrawalBlockQuery {
  userId?: string; source?: WithdrawalBlockSource; status?: WithdrawalBlockStatus | "not_cleared"; limit: number; before?: string;
}

/** The console's list, newest first, and how many there are in each status (across every source). */
export async function listWithdrawalBlocks(q: WithdrawalBlockQuery) {
  const where: SQL[] = [];
  if (q.userId) where.push(eq(withdrawalBlocks.userId, q.userId));
  if (q.source) where.push(eq(withdrawalBlocks.source, q.source));
  if (q.status === "not_cleared") where.push(NOT_CLEARED);
  else if (q.status) where.push(eq(withdrawalBlocks.status, q.status));
  if (q.before) where.push(lt(withdrawalBlocks.createdAt, new Date(q.before)));
  const rows = await db.select().from(withdrawalBlocks).where(and(...where)).orderBy(desc(withdrawalBlocks.createdAt), desc(withdrawalBlocks.id)).limit(q.limit);
  const tally = await db.select({ status: withdrawalBlocks.status, n: count() }).from(withdrawalBlocks).groupBy(withdrawalBlocks.status);
  const counts = Object.fromEntries(WITHDRAWAL_BLOCK_STATUSES.map((s) => [s, tally.find((t) => t.status === s)?.n ?? 0])) as Record<WithdrawalBlockStatus, number>;
  return { blocks: rows.map(withdrawalBlockView), counts };
}

/** The block, locked after its person (the money paths' lock order: the users row first). */
async function lockBlock(tx: Tx, blockId: string) {
  const [pre] = await db.select({ userId: withdrawalBlocks.userId }).from(withdrawalBlocks).where(eq(withdrawalBlocks.id, blockId));
  if (!pre) throw paymentsError(404, "not_found");
  await lockPerson(tx, pre.userId);
  const [b] = await tx.select().from(withdrawalBlocks).where(eq(withdrawalBlocks.id, blockId)).for("update");
  return b;
}

/** An admin checked the reason and asks to lift it. Nothing changes for the person until a different admin confirms. */
export async function requestWithdrawalBlockClear(adminUserId: string, blockId: string, reason: string) {
  return moneyTransaction(async (tx) => {
    const b = await lockBlock(tx, blockId);
    if (b.userId === adminUserId) throw paymentsError(403, OWN_TRANSACTION);
    if (b.status !== "open") throw paymentsError(409, b.status === "cleared" ? "block_cleared" : "clearance_pending", { status: b.status });
    const now = new Date();
    const [asked] = await tx.update(withdrawalBlocks).set({ status: "awaiting_second_admin", clearReason: reason, clearRequestedByUserId: adminUserId, clearRequestedAt: now })
      .where(eq(withdrawalBlocks.id, b.id)).returning();
    await recordAdminAction(tx, {
      adminUserId, action: "payments.withdrawal_block_clear_requested", targetType: "user", targetId: b.userId, reason,
      before: { blockId: b.id, source: b.source, status: b.status }, after: { blockId: b.id, status: asked.status },
    });
    return withdrawalBlockView(asked);
  });
}

/** A second admin confirms: not whoever asked, not the account holder. The block stops counting. Logged. */
export async function confirmWithdrawalBlockClear(adminUserId: string, blockId: string, now = new Date()) {
  return moneyTransaction(async (tx) => {
    const b = await lockBlock(tx, blockId);
    if (b.status !== "awaiting_second_admin") throw paymentsError(409, "clearance_not_pending", { status: b.status });
    if (b.clearRequestedByUserId === adminUserId) throw paymentsError(403, SECOND_ADMIN_REQUIRED);
    if (b.userId === adminUserId) throw paymentsError(403, OWN_TRANSACTION);
    const [done] = await tx.update(withdrawalBlocks).set({ status: "cleared", clearedByUserId: adminUserId, clearedAt: now }).where(eq(withdrawalBlocks.id, b.id)).returning();
    await recordAdminAction(tx, {
      adminUserId, action: "payments.withdrawal_block_cleared", targetType: "user", targetId: b.userId, reason: b.clearReason ?? "",
      before: { blockId: b.id, source: b.source, status: b.status }, after: { blockId: b.id, status: done.status, requestedBy: b.clearRequestedByUserId, clearedAt: now.toISOString() },
    });
    return withdrawalBlockView(done);
  });
}
