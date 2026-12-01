/**
 * The worker's overdue-party sweep (apps/worker/src/partyStart.ts) against the real database: a party past
 * its start by more than the grace period starts if it can, or is cancelled with refunds; anything inside
 * the grace period, in the future or already started is left alone; a second sweep does nothing. A party whose
 * set is short of what it says it plays (or under the minimum) is cancelled and refunded at its start (ADR 0020).
 */
import { afterAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { chatMessages, chatThreads, db, getPartyConfig, ledger, parties, partyPlayers, partyQuestions, sql, type User } from "@contestly/db";
import { kobo } from "@contestly/shared";
import { SWEEP_GRACE_MS, TOO_FEW_QUESTIONS_MESSAGE, startOrCancel, sweepOverdue, type StartDeps } from "../../worker/src/partyStart.js";
import { giveSet, makeUser, tag } from "./harness.js";

const events: { partyId: string; status: string }[] = [];
const watchdogs: string[] = [];
const deps: StartDeps = {
  emit: async (ev) => events.push(ev),
  publishLine: async () => undefined,
  queueWatchdog: async (id) => watchdogs.push(id),
};
const now = new Date();
const ENTRY = kobo(100);

async function party(name: string, startsAt: Date, players: User[], status: "open" | "live" = "open") {
  const [p] = await db.insert(parties).values({
    createdByUserId: players[0]?.id ?? (await makeUser(`sweephost${name}`)).id, title: `sweep ${name} ${tag}`, category: "General knowledge", maxPlayers: 10,
    funding: "pooled", entryKobo: ENTRY, split: [100], status, startsAt,
  }).returning();
  for (const u of players) {
    await db.transaction(async (tx) => {
      await ledger.post(tx, { userId: u.id, kind: "cash", amountKobo: ENTRY, type: "topup", idempotencyKey: `t:sweep:${p.id}:${u.id}` });
      await ledger.charge(tx, { userId: u.id, amountKobo: ENTRY, type: "party_entry", refType: "party", refId: p.id, idempotencyKey: `party_entry:${p.id}:${u.id}` });
      await tx.insert(partyPlayers).values({ partyId: p.id, userId: u.id });
    });
  }
  return p;
}
const statusOf = async (id: string) => (await db.select().from(parties).where(eq(parties.id, id)))[0].status;

afterAll(async () => { await sql.end(); });

describe("the overdue-party sweep", () => {
  it("starts what can start, cancels and refunds what can't, and leaves the rest alone", async () => {
    const { minPlayers } = await getPartyConfig();
    const crowd = await Promise.all(Array.from({ length: Math.max(minPlayers, 2) }, (_, i) => makeUser(`sweepcrowd${i}`)));
    const loner = await makeUser("sweeploner");
    const late = new Date(now.getTime() - 10 * 60_000);
    const full = await giveSet(await party("full", late, crowd));
    const empty = await party("empty", late, minPlayers > 1 ? [loner] : []);
    const withinGrace = await party("grace", new Date(now.getTime() - SWEEP_GRACE_MS / 2), []);
    const future = await party("future", new Date(now.getTime() + 60_000), []);
    const alreadyLive = await party("live", late, [], "live");

    const swept = await sweepOverdue(deps, now);
    const mine = swept.filter((s) => [full.id, empty.id, withinGrace.id, future.id, alreadyLive.id].includes(s.id));
    expect(mine.map((s) => [s.id, s.outcome]).sort()).toEqual([[full.id, "live"], [empty.id, "cancelled"]].sort());
    expect(mine.every((s) => s.lateMs >= 10 * 60_000)).toBe(true);

    expect(await statusOf(full.id)).toBe("live");
    expect(events).toContainEqual({ partyId: full.id, status: "live" });
    expect(watchdogs).toContain(full.id);
    expect(await statusOf(empty.id)).toBe("cancelled");
    const [emptyRow] = await db.select().from(parties).where(eq(parties.id, empty.id));
    expect([emptyRow.cancelledBy, emptyRow.cancelCode, emptyRow.cancelCounts]).toEqual(["system", "not_enough_players", { joined: minPlayers > 1 ? 1 : 0, needed: minPlayers }]);
    expect(events).toContainEqual({ partyId: empty.id, status: "cancelled" });
    if (minPlayers > 1) expect(await ledger.balances(loner.id)).toEqual({ cashKobo: ENTRY, bonusKobo: 0 });
    for (const p of [withinGrace, future]) expect(await statusOf(p.id)).toBe("open");
    expect(await statusOf(alreadyLive.id)).toBe("live");

    // A second sweep (or the real start job racing it) changes nothing and refunds nothing twice.
    const again = await sweepOverdue(deps, now);
    expect(again.filter((s) => [full.id, empty.id].includes(s.id))).toEqual([]);
    await db.delete(partyPlayers).where(inArray(partyPlayers.partyId, [withinGrace.id, future.id]));
  });

  it("a set short at the start: cancelled, every seat refunded, the room told why", async () => {
    const { minPlayers } = await getPartyConfig();
    const players = await Promise.all(Array.from({ length: Math.max(minPlayers, 2) }, (_, i) => makeUser(`sweepshort${i}`)));
    const late = new Date(now.getTime() - 10 * 60_000);
    // Says it plays 4, holds 3 (one deleted behind its back); and one with only 2, under the minimum.
    const short = await giveSet(await party("short", late, players));
    await db.update(parties).set({ questionCount: 4 }).where(eq(parties.id, short.id));
    const tooFew = await party("toofew", late, players.slice(0, 1));
    await db.insert(partyQuestions).values([0, 1].map((idx) => ({ partyId: tooFew.id, idx, format: "pick_one" as const, payload: { question: `q${idx}?`, options: ["a", "b", "c", "d"], correctIndex: 0 }, seconds: 15 })));
    await db.update(parties).set({ questionCount: 2 }).where(eq(parties.id, tooFew.id));
    await db.insert(partyPlayers).values({ partyId: tooFew.id, userId: players[1].id });

    for (const p of [short, tooFew]) {
      expect(await startOrCancel(deps, p.id)).toBe("cancelled");
      expect(await statusOf(p.id)).toBe("cancelled");
      expect((await db.select().from(parties).where(eq(parties.id, p.id)))[0].cancelCode).toBe("unplayable_set");
      expect(events).toContainEqual({ partyId: p.id, status: "cancelled" });
      const lines = await db.select({ text: chatMessages.text }).from(chatMessages).innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId)).where(and(eq(chatThreads.partyId, p.id)));
      expect(lines.map((l) => l.text)).toContain(TOO_FEW_QUESTIONS_MESSAGE);
    }
    // Every entry back: each player paid one entry into `short`, and players[0] one into `tooFew` too.
    expect(await ledger.balances(players[0].id)).toEqual({ cashKobo: 2 * ENTRY, bonusKobo: 0 });
    expect(await ledger.balances(players[1].id)).toEqual({ cashKobo: ENTRY, bonusKobo: 0 });
    expect(watchdogs).not.toContain(short.id);
  });
});
