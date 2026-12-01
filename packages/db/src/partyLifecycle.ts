/**
 * Cancelling a party with refunds: the one path every cancel takes (too few players, no playable set,
 * a room lost mid-round, an admin, the host). Runs inside the caller's transaction with the party row
 * locked; the caller tells the room. Idempotent: every refund is keyed per seat, the host's fund release
 * per party, so running it twice moves nothing the second time.
 */
import { and, count, eq, inArray } from "drizzle-orm";
import { MIN_PARTY_QUESTIONS, NOT_HOST, PARTY_CLOSED, PARTY_LIVE, hostCancelMessage, type CancelCounts, type ChatMessage, type HostCancelResponse } from "@contestly/shared";
import { db, type Tx } from "./client.js";
import { ledgerAccounts, ledgerEntries, parties, partyPlayers, partyQuestions, users, type Party } from "./schema.js";
import { recordAdminAction, systemActorId } from "./admin.js";
import { partyLifecycleLine, partyLineByKey } from "./chat.js";
import { isHostTeam } from "./host.js";
import * as ledger from "./ledger.js";
import { entryChargeKey } from "./seats.js";
import { nudge } from "./nudges/record.js";

/**
 * Who cancelled and why, kept on the party: the code always, the counts for not_enough_players, the host's id and
 * typed note for a host's cancel. An admin's identity and reason live in admin_actions.
 */
export type CancelledByInput =
  | { by: "system"; reason: "not_enough_players"; counts: CancelCounts }
  | { by: "system"; reason: "unplayable_set" | "technical" }
  | { by: "admin"; reason: "admin_cancelled" }
  | { by: "host"; reason: "host_cancelled"; userId: string; note?: string | null };

/**
 * Refund every entry leg by leg, release exactly what was held for the host's cash prize, mark it cancelled
 * (by whom and why), write `message` in the party chat, and record the party_cancelled nudge for everyone seated
 * and the host (not a host who cancelled it themselves), all in the caller's transaction. Returns the seats
 * refunded and that line, which the caller publishes once the transaction commits.
 */
export async function refundAndCancel(tx: Tx, p: Party, message: string, cancel: CancelledByInput): Promise<{ players: number; line: ChatMessage }> {
  const players = await tx.select().from(partyPlayers).where(eq(partyPlayers.partyId, p.id));
  // A seat charged under its own key (one per seat since leaving exists) is refunded under its own key too.
  for (const pl of players) await ledger.refund(tx, { chargeKey: entryChargeKey(pl), type: "party_refund", refType: "party", refId: p.id, idempotencyKey: pl.entryKey ? `party_refund:${pl.id}` : `party_refund:${p.id}:${pl.userId}` });
  await ledger.release(tx, { holdKey: `party_fund:${p.id}`, type: "party_refund", refType: "party", refId: p.id, idempotencyKey: `party_fund_refund:${p.id}` });
  const counts = cancel.reason === "not_enough_players" ? cancel.counts : null;
  await tx.update(parties).set({
    status: "cancelled", endedAt: new Date(), cancelledBy: cancel.by, cancelCode: cancel.reason, cancelCounts: counts,
    ...(cancel.by === "host" ? { cancelledByUserId: cancel.userId, cancelReason: cancel.note ?? null } : {}),
  }).where(eq(parties.id, p.id));
  const line = await partyLifecycleLine(tx, p.id, "cancelled", message);
  await nudgeCancelled(tx, p, cancel, players.map((pl) => pl.userId), counts);
  return { players: players.length, line };
}

/** party_cancelled to everyone seated and to the host, unless the host is who cancelled it. Once per person per party. */
async function nudgeCancelled(tx: Tx, p: Party, cancel: CancelledByInput, seated: string[], counts: CancelCounts | null) {
  const base = { partyId: p.id, title: p.title, reason: cancel.reason, ...(counts ?? {}) };
  const toHost = cancel.by === "host" ? [] : [p.createdByUserId];
  for (const [userId, forHost] of [...toHost.map((u) => [u, true] as const), ...seated.filter((u) => u !== p.createdByUserId).map((u) => [u, false] as const)]) {
    await nudge(tx, { userId, kind: "party_cancelled", data: { ...base, forHost }, ref: { type: "party", id: p.id }, dedupeKey: `party_cancelled:${p.id}`, about: forHost ? [] : [p.createdByUserId] });
  }
}

export const UNRANKABLE_MESSAGE = "Nobody in this party could be placed, so it was cancelled.";

/**
 * A finished round in which nobody can be ranked for prizes (everyone signed up was banned mid-game, say)
 * still has money in its pot: settlement must never leave it there (ADR 0013). Cancel it as the system,
 * refunding every seat the way it was paid, banned players included: a ban's wallet freeze (row 11) is what
 * holds their money, not the party. Logged as a system action naming the banned seats. Caller holds the party row.
 */
export async function cancelUnrankable(tx: Tx, p: Party) {
  const seats = await tx.select({ seatId: partyPlayers.id, userId: partyPlayers.userId, bannedAt: users.bannedAt, banReason: users.banReason }).from(partyPlayers)
    .innerJoin(users, eq(users.id, partyPlayers.userId)).where(eq(partyPlayers.partyId, p.id));
  const banned = seats.filter((s) => s.bannedAt).map((s) => ({ seatId: s.seatId, userId: s.userId, bannedAt: s.bannedAt!.toISOString(), banReason: s.banReason }));
  const out = await refundAndCancel(tx, p, UNRANKABLE_MESSAGE, { by: "system", reason: "technical" });
  await recordAdminAction(tx, {
    adminUserId: await systemActorId(tx), action: "party.cancel_unplaceable", targetType: "party", targetId: p.id,
    reason: "settlement could place nobody; every seat refunded as paid", before: { status: p.status }, after: { status: "cancelled", seats: seats.length, bannedSeats: banned },
  });
  return { ...out, bannedSeats: banned.length };
}

/** What's in a party's pot right now (0 if it never had one). */
export async function potBalance(tx: Tx, partyId: string) {
  const [row] = await tx.select({ b: ledgerAccounts.balanceKobo }).from(ledgerAccounts).where(and(eq(ledgerAccounts.kind, "party_pot"), eq(ledgerAccounts.scope, partyId)));
  return row?.b ?? 0;
}

/**
 * Settlement found nobody it can place: if the pot has money in it, cancel (cancelUnrankable) and return
 * what happened; with an empty pot (a free party only guests played) there's nothing to do: null.
 */
export async function cancelIfUnplaceable(tx: Tx, p: Party) {
  if ((await potBalance(tx, p.id)) === 0) return null;
  return cancelUnrankable(tx, p);
}

export const ADMIN_CANCEL_MESSAGE = "This party was cancelled by Contestly.";

/**
 * An admin's cancel: refunds and cancels a scheduled or live party; anything already over is left alone.
 * The line comes back for the caller to publish after the commit; a replay (already cancelled by an admin)
 * gets it again with cancelled false, so a job that failed after its commit can still announce it.
 */
export async function adminCancelParty(tx: Tx, partyId: string): Promise<{ cancelled: boolean; refunded: number; line: ChatMessage | null }> {
  const [p] = await tx.select().from(parties).where(eq(parties.id, partyId)).for("update");
  if (p?.status === "cancelled" && p.cancelledBy === "admin") return { cancelled: false, refunded: 0, line: await partyLineByKey(tx, p.id, "cancelled") };
  if (!p || (p.status !== "open" && p.status !== "live")) return { cancelled: false, refunded: 0, line: null };
  const out = await refundAndCancel(tx, p, ADMIN_CANCEL_MESSAGE, { by: "admin", reason: "admin_cancelled" });
  return { cancelled: true, refunded: out.players, line: out.line };
}

/**
 * What a cancel gave back, read from the ledger (and the seats, which stay after a cancel), so a first
 * answer and a retry are the same.
 */
async function cancelRefunds(tx: Tx, partyId: string): Promise<HostCancelResponse["refunded"]> {
  const [{ n }] = await tx.select({ n: count() }).from(partyPlayers).where(eq(partyPlayers.partyId, partyId));
  const rows = await tx.select({ kind: ledgerAccounts.kind, amountKobo: ledgerEntries.amountKobo, key: ledgerEntries.idempotencyKey })
    .from(ledgerEntries).innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
    .where(and(eq(ledgerEntries.type, "party_refund"), eq(ledgerEntries.refType, "party"), eq(ledgerEntries.refId, partyId), inArray(ledgerAccounts.kind, [...ledger.USER_ACCOUNT_KINDS])));
  const seats = rows.filter((r) => !r.key.startsWith("party_fund_refund:"));
  const sum = (xs: typeof rows) => xs.reduce((a, r) => a + Number(r.amountKobo), 0);
  return {
    seats: Number(n),
    toBonusKobo: sum(seats.filter((r) => r.kind === "bonus")),
    toCashKobo: sum(seats.filter((r) => r.kind === "cash")),
    prizeReleasedKobo: sum(rows.filter((r) => r.key.startsWith("party_fund_refund:"))),
  };
}

export type HostCancelOutcome =
  | { ok: true; result: HostCancelResponse; party: Party; line?: ChatMessage }
  | { ok: false; status: 403 | 409; error: typeof NOT_HOST | typeof PARTY_LIVE | typeof PARTY_CLOSED };

/**
 * The host cancels their own party (CLAUDE.md, Parties): while it's open, inside the leave lock or not,
 * until it goes live. Same refund path as every cancel, in the caller's transaction with the row locked.
 * A host retrying a cancel they made gets the same result back; a party cancelled any other way is closed.
 */
export async function hostCancelParty(tx: Tx, partyId: string, userId: string, reason?: string): Promise<HostCancelOutcome | null> {
  const [p] = await tx.select().from(parties).where(eq(parties.id, partyId)).for("update");
  if (!p) return null;
  if (!(await isHostTeam(p, userId, tx))) return { ok: false, status: 403, error: NOT_HOST };
  if (p.status === "cancelled" && p.cancelledBy === "host") {
    return { ok: true, result: { cancelled: true, replayed: true, refunded: await cancelRefunds(tx, p.id) }, party: p };
  }
  if (p.status === "live") return { ok: false, status: 409, error: PARTY_LIVE };
  if (p.status !== "open") return { ok: false, status: 409, error: PARTY_CLOSED };
  const { line } = await refundAndCancel(tx, p, hostCancelMessage(p), { by: "host", reason: "host_cancelled", userId, note: reason });
  return { ok: true, result: { cancelled: true, replayed: false, refunded: await cancelRefunds(tx, p.id) }, party: p, line };
}

/** Players seated in a party: what the start check, start-now and the host's lobby all count (the host never takes a seat). */
export async function seatedCount(conn: Tx | typeof db, partyId: string): Promise<number> {
  const [{ n }] = await conn.select({ n: count() }).from(partyPlayers).where(eq(partyPlayers.partyId, partyId));
  return Number(n);
}

/** The host's set is playable: at least MIN_PARTY_QUESTIONS, as many as the party says it plays (ADR 0020). */
export async function setPlayable(conn: Tx | typeof db, p: Pick<Party, "id" | "questionCount">): Promise<boolean> {
  const [{ n }] = await conn.select({ n: count() }).from(partyQuestions).where(and(eq(partyQuestions.partyId, p.id), eq(partyQuestions.status, "pending")));
  return Number(n) >= MIN_PARTY_QUESTIONS && Number(n) === p.questionCount;
}

/** The room opened a question: the stall check measures from here (packages/db so the room and tests share it). */
export async function markRoundProgress(partyId: string, at = new Date()) {
  await db.update(parties).set({ roundProgressAt: at }).where(eq(parties.id, partyId));
}
