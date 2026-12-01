/**
 * Held prizes (ADR 0020 §9): the linked-winner hold at settlement and the admin's decision.
 *
 * At settlement every cash prize is decided before it's paid (payCashPrizes): a winner linked to the host (the raw
 * relationships, linksToHost) whose prize is above the party's linkedHoldThresholdKobo has it credited into their
 * prize_hold ledger account, not their cash, so it can't be withdrawn, spent or used to repay a debt; a held_prizes
 * row records it and a warning alert is raised.
 *
 * One admin decides, with a reason, never the host, the winner or anyone the decision pays. Clear: the hold moves
 * into their cash through ledger.journal() (where what they owe is repaid first, as with any credit). Reject: the
 * hold goes back into the party's pot, then to the best-placed eligible player without a prize (decided the same
 * way, so possibly held in turn); with nobody to pass it to, a host's prize goes back to the host and a pooled one
 * is refunded evenly to the other seats (with nobody at all, it's forfeited to the treasury). Every movement is a
 * journal keyed by the row (or by the party and the recipient, like settlement's own prize keys), and the row is
 * locked, so a replay moves nothing. Lock order (ADR 0013): the people's users rows, then the party and the held
 * row, then the ledger.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { evenShares, holdsPrize, nextPlaced } from "@contestly/game";
import { OWN_TRANSACTION, PRIZE_LINK_KINDS, hostWrittenRulesSchema, type HeldPrizeOutcome, type HostWrittenRules, type PrizeLinkKind } from "@contestly/shared";
import { db, type Tx } from "../client.js";
import { blocks, liftedBlocks, contactMatches, cornerNewPlayers, crewMembers, crews, partyInvites, heldPrizes, parties, partyPlayers, playedWith, userSignals, users, type HeldPrize, type Party } from "../schema.js";
import { adminAlert } from "../alerts.js";
import { recordAdminAction } from "../admin.js";
import { moneyTransaction } from "../retry.js";
import { publicHostId } from "../host.js";
import { brandTeamBarredFrom } from "../brands/team.js";
import { currentPartyTemplates, getSocialConfig } from "../config.js";
import * as ledger from "../ledger.js";

export const HELD_PRIZE_ALERT_KIND = "prizes.linked_winner_held";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const httpError = (statusCode: number, code: string, details?: Record<string, unknown>) => Object.assign(new Error(code), { statusCode, ...(details ? { details } : {}) });

/**
 * How `userId` is linked to the host, from the raw relationships rather than yourPeople() (which drops blocked
 * pairs, so a host could block a friend to dodge it): crew mates in a live crew, contacts either way, played
 * together within yourPeopleDays before the party, a block either way made in the `recentBlockDays` before the
 * party (or since), standing or lifted since (lifted_blocks), an account younger than `newAccountDays` that came in through the host's invite to this party
 * or signed up from the host's invite (invited_new), an install id seen on both accounts, and an IP both used
 * around the party (`ipWindowHoursBefore` before it to its end) that no more than `maxAccountsPerIp` accounts used
 * then (more is a carrier's shared address). Only signed-up accounts made before the window count towards that, so
 * guest sessions or fresh accounts opened on the same Wi-Fi can't make it look busy. "Used" is
 * first_seen_at..last_seen_at overlapping the window.
 */
async function linksToHost(tx: Tx, p: Party, userId: string, rules: HostWrittenRules): Promise<PrizeLinkKind[]> {
  const hostId = p.createdByUserId;
  const partyAt = p.liveAt ?? p.startsAt;
  const { yourPeopleDays } = await getSocialConfig(tx);
  const playedSince = new Date(partyAt.getTime() - yourPeopleDays * DAY_MS);
  const blockedSince = new Date(partyAt.getTime() - rules.recentBlockDays * DAY_MS);
  const newSince = new Date(partyAt.getTime() - rules.newAccountDays * DAY_MS);
  // The IP window: hours before the party to its end (now, at settlement; its end, on a later reject's pass-on).
  const ipFrom = new Date(partyAt.getTime() - rules.ipWindowHoursBefore * HOUR_MS);
  const ipTo = p.endedAt ?? new Date();
  const [row] = await tx.execute(sql`
    select
      exists(select 1 from ${crewMembers} a join ${crewMembers} b on b.crew_id = a.crew_id join ${crews} c on c.id = a.crew_id and c.archived_at is null
        where a.user_id = ${hostId} and b.user_id = ${userId}) as crew,
      exists(select 1 from ${contactMatches} where (user_id = ${hostId} and contact_user_id = ${userId}) or (user_id = ${userId} and contact_user_id = ${hostId})) as contact,
      exists(select 1 from ${playedWith} where user_a = least(${hostId}::uuid, ${userId}::uuid) and user_b = greatest(${hostId}::uuid, ${userId}::uuid)
        and last_played_at >= ${playedSince.toISOString()}::timestamptz) as played_with,
      (exists(select 1 from ${blocks} where ((blocker_id = ${hostId} and blocked_id = ${userId}) or (blocker_id = ${userId} and blocked_id = ${hostId}))
        and created_at >= ${blockedSince.toISOString()}::timestamptz)
       or exists(select 1 from ${liftedBlocks} where ((blocker_id = ${hostId} and blocked_id = ${userId}) or (blocker_id = ${userId} and blocked_id = ${hostId}))
        and blocked_at >= ${blockedSince.toISOString()}::timestamptz)) as recent_block,
      (exists(select 1 from ${users} where id = ${userId} and created_at >= ${newSince.toISOString()}::timestamptz)
        and (exists(select 1 from ${partyInvites} where party_id = ${p.id} and inviter_id = ${hostId} and invitee_id = ${userId})
          or exists(select 1 from ${cornerNewPlayers} where user_id = ${userId} and host_user_id = ${hostId} and via = 'invite'))) as invited_new,
      exists(select 1 from ${userSignals} a join ${userSignals} b on b.kind = a.kind and b.value = a.value
        where a.kind = 'install' and a.user_id = ${hostId} and b.user_id = ${userId}) as install,
      exists(select 1 from ${userSignals} a join ${userSignals} b on b.kind = a.kind and b.value = a.value
        where a.kind = 'ip' and a.user_id = ${hostId} and b.user_id = ${userId}
          and a.last_seen_at >= ${ipFrom.toISOString()}::timestamptz and a.first_seen_at <= ${ipTo.toISOString()}::timestamptz
          and b.last_seen_at >= ${ipFrom.toISOString()}::timestamptz and b.first_seen_at <= ${ipTo.toISOString()}::timestamptz
          and (select count(distinct c.user_id) from ${userSignals} c join ${users} cu on cu.id = c.user_id
                where c.kind = 'ip' and c.value = a.value and not cu.is_guest and cu.created_at < ${ipFrom.toISOString()}::timestamptz
                and c.last_seen_at >= ${ipFrom.toISOString()}::timestamptz and c.first_seen_at <= ${ipTo.toISOString()}::timestamptz) <= ${rules.maxAccountsPerIp}) as ip`) as unknown as Record<PrizeLinkKind, boolean>[];
  return PRIZE_LINK_KINDS.filter((k) => row[k]);
}

export interface CashPrize { userId: string; place: number; amountKobo: number }

/**
 * The party's own copy of the rules; one from before the linked-winner hold (or before copies were kept) takes the
 * current config's (never code's).
 */
async function rulesOf(tx: Tx, p: Party): Promise<HostWrittenRules> {
  const own = hostWrittenRulesSchema.safeParse(p.hostRules);
  return own.success ? own.data : (await currentPartyTemplates(tx)).config.rules;
}

/**
 * Pay cash prizes, each decided first: a winner linked to the host whose prize is above the threshold has it go into
 * their prize hold (with a held_prizes row and a warning alert that commit with it); everyone else's into cash. Both
 * are keyed party_prize:<party>:<user>, so a prize is paid once, one way. Goods aren't money and never get here. The
 * caller holds the winners' users rows (ADR 0013). Returns the rows it held.
 */
export async function payCashPrizes(tx: Tx, p: Party, prizes: CashPrize[]): Promise<HeldPrize[]> {
  const paid = prizes.filter((x) => x.amountKobo > 0);
  const rules = paid.length ? await rulesOf(tx, p) : null;
  const held: HeldPrize[] = [];
  for (const prize of paid) {
    const key = `party_prize:${p.id}:${prize.userId}`;
    const links = await linksToHost(tx, p, prize.userId, rules!);
    if (holdsPrize(links, prize.amountKobo, rules!.linkedHoldThresholdKobo)) {
      await ledger.journal(tx, { type: "party_prize", refType: "party", refId: p.id, idempotencyKey: key, legs: [{ account: ledger.prizeHoldAccount(prize.userId), amountKobo: prize.amountKobo }, { account: pot(p.id), amountKobo: -prize.amountKobo }] });
      const evidence = { links, thresholdKobo: rules!.linkedHoldThresholdKobo };
      const [row] = await tx.insert(heldPrizes).values({ partyId: p.id, userId: prize.userId, hostUserId: p.createdByUserId, place: prize.place, amountKobo: prize.amountKobo, evidence })
        .onConflictDoNothing().returning();
      if (row) {
        held.push(row);
        await adminAlert({
          kind: HELD_PRIZE_ALERT_KIND, severity: "warning", subject: "A prize is held: the winner is linked to the host",
          dedupeKey: `prize_held:${row.id}`, refType: "party", refId: p.id,
          details: { heldPrizeId: row.id, partyId: p.id, winnerId: prize.userId, hostId: p.createdByUserId, place: prize.place, amountKobo: prize.amountKobo, ...evidence },
        }, tx);
      }
    } else {
      await ledger.post(tx, { userId: prize.userId, kind: "cash", amountKobo: prize.amountKobo, type: "party_prize", refType: "party", refId: p.id, idempotencyKey: key });
    }
    await tx.update(partyPlayers).set({ prizeKobo: prize.amountKobo }).where(and(eq(partyPlayers.partyId, p.id), eq(partyPlayers.userId, prize.userId)));
  }
  return held;
}

/** What a person has in held prizes right now (0 when none). */
export async function heldPrizeKobo(conn: Tx | typeof db, userId: string): Promise<number> {
  const [{ total }] = await conn.select({ total: sql<number>`coalesce(sum(${heldPrizes.amountKobo}), 0)` }).from(heldPrizes)
    .where(and(eq(heldPrizes.userId, userId), eq(heldPrizes.status, "held")));
  return Number(total);
}

export const lockPeopleRows = (tx: Tx, ids: string[]) =>
  tx.select({ id: users.id }).from(users).where(inArray(users.id, [...new Set(ids)].sort())).orderBy(asc(users.id)).for("no key update");

async function lockHeld(tx: Tx, id: string) {
  const [row] = await tx.select().from(heldPrizes).where(eq(heldPrizes.id, id)).for("update");
  return row;
}

/**
 * Who may not decide a held prize (ADR 0013's own-transaction rule, widened): the host, the winner, and anyone the
 * decision would pay (a reject's pass-on or refunds).
 */
const interested = (row: HeldPrize, recipients: string[] = []) => new Set([row.userId, row.hostUserId, ...recipients]);

function refuseOwn(interestedIds: ReadonlySet<string>, adminUserId: string) {
  if (interestedIds.has(adminUserId)) throw httpError(403, OWN_TRANSACTION);
}

export interface DecisionOutcome { row: HeldPrize; replayed: boolean }

/** An admin clears a held prize: it moves from their hold into their cash. Never the host or the winner (the one it pays). */
export async function clearHeldPrize(adminUserId: string, id: string, reason: string): Promise<DecisionOutcome> {
  return moneyTransaction(async (tx) => {
    const [pre] = await tx.select({ userId: heldPrizes.userId }).from(heldPrizes).where(eq(heldPrizes.id, id));
    if (!pre) throw httpError(404, "not_found");
    await lockPeopleRows(tx, [pre.userId]);
    const row = await lockHeld(tx, id);
    if (row.status === "cleared") return { row, replayed: true };
    if (row.status !== "held") throw httpError(409, "prize_already_decided", { status: row.status });
    refuseOwn(interested(row), adminUserId);
    // The prize becomes their cash: through journal(), so what they owe is repaid from it first, as from any credit.
    await ledger.journal(tx, { type: "held_prize_cleared", refType: "party", refId: row.partyId, idempotencyKey: `held_prize_clear:${row.id}`, legs: [{ account: ledger.prizeHoldAccount(row.userId), amountKobo: -row.amountKobo }, { account: cashOf(row.userId), amountKobo: row.amountKobo }] });
    const [done] = await tx.update(heldPrizes).set({ status: "cleared", decidedByUserId: adminUserId, reason, decidedAt: new Date() }).where(eq(heldPrizes.id, id)).returning();
    await recordAdminAction(tx, { adminUserId, action: "prizes.held_clear", targetType: "held_prize", targetId: id, reason, before: { status: row.status }, after: { status: done.status, userId: row.userId, amountKobo: row.amountKobo } });
    return { row: done, replayed: false };
  }, { label: "held prize clear" });
}

interface RejectPlan { outcome: HeldPrizeOutcome; place: number | null }

/** Where a rejected prize goes, by the rule (read only; the caller re-plans under the locks). */
async function planReject(tx: Tx, held: HeldPrize, p: Party): Promise<RejectPlan> {
  const seats = await tx.select({ userId: partyPlayers.userId, rank: partyPlayers.rank, prizeKobo: partyPlayers.prizeKobo, isGuest: users.isGuest, bannedAt: users.bannedAt })
    .from(partyPlayers).innerJoin(users, eq(users.id, partyPlayers.userId)).where(eq(partyPlayers.partyId, p.id));
  const rejected = await tx.select({ userId: heldPrizes.userId }).from(heldPrizes).where(and(eq(heldPrizes.partyId, p.id), eq(heldPrizes.status, "rejected")));
  const excluded = new Set([held.userId, ...rejected.map((r) => r.userId)]);
  const paid = new Set(seats.filter((s) => (s.prizeKobo ?? 0) > 0).map((s) => s.userId));
  // The same eligibility as settlement: signed up, not banned, not on the brand's team.
  const team = await brandTeamBarredFrom(tx, p);
  const next = nextPlaced(seats.map((s) => ({ userId: s.userId, rank: s.rank, eligible: !s.isGuest && !s.bannedAt && !team.has(s.userId) })), paid, excluded);
  if (next) return { outcome: { kind: "passed_on", to: [{ userId: next, amountKobo: held.amountKobo }] }, place: seats.find((s) => s.userId === next)!.rank };
  // Back to whoever funded it: the party's public host (a brand's wallet for a brand's party, ADR 0017).
  if (p.funding === "host") return { outcome: { kind: "returned_to_host", to: [{ userId: publicHostId(p), amountKobo: held.amountKobo }] }, place: null };
  const others = seats.filter((s) => !excluded.has(s.userId)).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity));
  if (!others.length) return { outcome: { kind: "forfeited", to: [{ userId: await ledger.treasuryUserId(tx), amountKobo: held.amountKobo }] }, place: null };
  const shares = evenShares(held.amountKobo, others.length);
  return { outcome: { kind: "refunded", to: others.map((s, i) => ({ userId: s.userId, amountKobo: shares[i] })).filter((t) => t.amountKobo > 0) }, place: null };
}

const pot = (partyId: string): ledger.AccountRef => ({ system: "party_pot", scope: partyId });
const cashOf = (userId: string): ledger.AccountRef => ({ userId, kind: "cash" });
const JOURNAL_TYPE: Record<Exclude<HeldPrizeOutcome["kind"], "passed_on">, string> = {
  returned_to_host: "held_prize_returned", refunded: "held_prize_refund", forfeited: "held_prize_forfeit",
};

/**
 * An admin rejects a held prize, with a reason: taken back from the winner and moved by the rule. Idempotent: a
 * reject after the reject answers it (replayed). Refused once cleared. Logged.
 */
export async function rejectHeldPrize(adminUserId: string, id: string, reason: string): Promise<DecisionOutcome> {
  return moneyTransaction(async (tx) => {
    const [pre] = await tx.select().from(heldPrizes).where(eq(heldPrizes.id, id));
    if (!pre) throw httpError(404, "not_found");
    if (pre.status === "rejected") return { row: pre, replayed: true };
    const [party] = await tx.select().from(parties).where(eq(parties.id, pre.partyId));
    const planned = await planReject(tx, pre, party);
    // People first, then the party and the held row (ADR 0013's lock order), then re-plan under the locks.
    await lockPeopleRows(tx, [pre.userId, ...planned.outcome.to.map((t) => t.userId)]);
    const [p] = await tx.select().from(parties).where(eq(parties.id, pre.partyId)).for("update");
    const held = await lockHeld(tx, id);
    if (held.status === "rejected") return { row: held, replayed: true };
    if (held.status !== "held") throw httpError(409, "prize_already_decided", { status: held.status });
    const plan = await planReject(tx, held, p);
    if (JSON.stringify(plan.outcome) !== JSON.stringify(planned.outcome)) throw httpError(409, "party_changed_try_again");
    // Nobody the reject would pay decides it (an admin who placed next, or is due a refund), nor the host or winner.
    refuseOwn(interested(held, plan.outcome.to.map((t) => t.userId)), adminUserId);

    // Out of their hold, never their cash: it was never theirs to spend.
    await ledger.journal(tx, { type: "held_prize_rejected", refType: "party", refId: p.id, idempotencyKey: `held_prize_reject:${held.id}`, legs: [{ account: ledger.prizeHoldAccount(held.userId), amountKobo: -held.amountKobo }, { account: pot(p.id), amountKobo: held.amountKobo }] });
    await tx.update(partyPlayers).set({ prizeKobo: 0 }).where(and(eq(partyPlayers.partyId, p.id), eq(partyPlayers.userId, held.userId)));
    if (plan.outcome.kind === "passed_on") {
      // The new winner is decided the same way (and may be held in turn); their party_prize key, like settlement's.
      const to = plan.outcome.to[0];
      await payCashPrizes(tx, p, [{ userId: to.userId, place: plan.place ?? held.place, amountKobo: to.amountKobo }]);
    } else {
      for (const t of plan.outcome.to) {
        await ledger.journal(tx, { type: JOURNAL_TYPE[plan.outcome.kind], refType: "party", refId: p.id, idempotencyKey: `held_prize_${plan.outcome.kind}:${held.id}:${t.userId}`, legs: [{ account: pot(p.id), amountKobo: -t.amountKobo }, { account: cashOf(t.userId), amountKobo: t.amountKobo }] });
      }
    }
    const [done] = await tx.update(heldPrizes).set({ status: "rejected", decidedByUserId: adminUserId, reason, decidedAt: new Date(), outcome: plan.outcome }).where(eq(heldPrizes.id, id)).returning();
    await recordAdminAction(tx, { adminUserId, action: "prizes.held_reject", targetType: "held_prize", targetId: id, reason, before: { status: held.status, userId: held.userId, amountKobo: held.amountKobo }, after: { status: done.status, outcome: plan.outcome } });
    return { row: done, replayed: false };
  }, { label: "held prize reject" });
}
