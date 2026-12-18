/**
 * Stakes against the running stack: the limits endpoint, entries switched off (ADR 0020) and every refusal checkStakes
 * makes once they're on for the run, leaving a staked party (the entry back, the lobby room drops the player and shows
 * the seats) and the host cancelling it (every seat refunded, the room told and closed), the host's cash prize and the
 * platform fee held at creation, the prize paid out by place with no rake and the fee taken at settlement, both
 * released on cancel; the linked-winner hold (a host's contact wins a cash prize: held, alerted, cleared by one admin,
 * never the host); and a brand's goods awarded one fulfilment per place.
 * Rounds aren't played here (sim:hosted does that): a party is settled by writing ranks and queueing the worker's settle job.
 *
 * TEST-ONLY: writes ranks and a contact match straight to Postgres, and switches entries on and a fee for the run
 * through the admin's party limits (put back as found, even on failure).
 */
import { Client } from "colyseus.js";
import { and, eq } from "drizzle-orm";
import { adminAlerts, db, heldPrizes, ledgerEntries, parties, partyPlayers, partyQuestions, prizeFulfilments, sql, users } from "@contestly/db";
import { closeQueues, partyQueue } from "@contestly/queue";
import { LEFT_PARTY, MSG, PARTY_ROOM, kobo, platformFeeKobo, type PartyLimitsResponse } from "@contestly/shared";
import { putBack, RT, SIM_ADMIN, api, call, confirmAdults, failureCount, hostCashPrize, makeContacts, ok, partyBody, partyNetKobo, promoteStart, setPartyLimits, waitFor } from "./sim-lib.js";

const RUN = Date.now().toString(36).slice(-5);
const pooled = partyBody("Stakes sim pooled", { funding: "pooled", entryKobo: kobo(750), maxPlayers: 8, split: "70_30" });
const hostCash = partyBody("Stakes sim host cash", { ...hostCashPrize(kobo(10_000)), maxPlayers: 6, split: "70_30" });
const free = partyBody("Stakes sim free", { funding: "pooled", entryKobo: 0, maxPlayers: 6, split: "winner" });
const goods = partyBody("Stakes sim goods", {
  funding: "host", entryKobo: 0, maxPlayers: 10, split: "60_30_10", prizeKind: "product",
  places: [{ text: "A PlayStation 5", valueKobo: kobo(900_000) }, { text: "Wireless headphones" }, { text: "A branded hoodie", valueKobo: kobo(25_000) }],
});
const FEE = { feeBps: 500, feeMinKobo: kobo(100), feeMaxKobo: kobo(5_000) };
const partyJobs = partyQueue();

/** An account's id by handle (a brand's too: nobody signs in as one, so not through GET /me). */
const userId = async (h: string) => (await db.select({ id: users.id }).from(users).where(eq(users.handle, h)))[0].id;
const cashOf = async (h: string) => (await api(h, "GET", "/me")).wallet.cashKobo as number;

/** Ranks written straight to the seats (best first), then the worker's own settle job. */
async function settleWith(partyId: string, handles: string[]) {
  await db.update(parties).set({ status: "live", liveAt: new Date() }).where(eq(parties.id, partyId));
  for (const [i, h] of handles.entries()) {
    await db.update(partyPlayers).set({ rank: i + 1, score: 100 * (handles.length - i) }).where(and(eq(partyPlayers.partyId, partyId), eq(partyPlayers.userId, await userId(h))));
  }
  await partyJobs.add("settle", { kind: "settle", partyId }, { jobId: `stakes-sim-settle-${partyId}` });
  return waitFor(async () => (await db.select({ status: parties.status }).from(parties).where(eq(parties.id, partyId)))[0]?.status === "finished", { tries: 40 });
}

/** Jollof Republic's owner, acting as the brand (ADR 0017): nobody signs in as a brand. */
const JOLLOF = { person: "chidi", brand: "jollofrepublic" };
// Fresh people for the cash prizes, so nobody is linked to the host (played together before) unless the sim makes them.
const [CASH_HOST, CASH_A, CASH_B, LINK_HOST, FRIEND, OTHER] = ["host", "a", "b", "lhost", "friend", "other"].map((n) => `st.${n}.${RUN}`);
for (const h of ["tunde", "ada.o", "kemz", "zee", JOLLOF, CASH_HOST, LINK_HOST]) await api(h, "POST", "/wallet/dev-topup", { nairaAmount: 30_000 });
for (const h of [CASH_A, CASH_B, FRIEND, OTHER]) await api(h, "GET", "/me");
// Cash is 18+ (ADR 0018 §9): everyone here who joins or hosts a prize party has confirmed a date of birth.
await confirmAdults("tunde", "ada.o", "kemz", "zee", "chidi", CASH_HOST, CASH_A, CASH_B, LINK_HOST, FRIEND, OTHER);
const KID = `st.kid.${RUN}`, UNSAID = `st.unsaid.${RUN}`;
await api(KID, "PATCH", "/me/demographics", { dateOfBirth: `${new Date().getUTCFullYear() - 15}-05-05` });
await api(UNSAID, "GET", "/me");

try {
console.log("==== limits ====");
const tunde = await api<PartyLimitsResponse>("tunde", "GET", "/parties/limits");
ok(tunde.limits.entriesEnabled === false, "entries are switched off (ADR 0020)");
const off = await call("tunde", "POST", "/parties", pooled);
ok(off.status === 422 && off.body.error === "entries_disabled", `so an entry fee is refused (${off.status} ${off.body.error})`);
ok((await setPartyLimits({ entriesEnabled: true }, "entries on")).entriesEnabled, "an admin switches entries on for the run");
const brand = await api<PartyLimitsResponse>(JOLLOF, "GET", "/parties/limits");
ok(tunde.limits.entryMinKobo === kobo(50) && tunde.limits.hostPrizeMinKobo === kobo(500) && tunde.limits.hostPrizeMaxKobo === kobo(500_000), "limits carry the defaults (entry from ₦50, host prize ₦500 to ₦500,000)");
ok(tunde.rakeBps === 1000, "limits carry the rake the pot preview takes");
ok(!tunde.canOfferGoods && brand.canOfferGoods, "only the verified brand may offer goods");

console.log("\n==== refusals ====");
const refusals: [string, string, object][] = [
  ["entry below the lowest", "entry_out_of_range", { ...pooled, entryKobo: kobo(20) }],
  ["entry above the highest", "entry_out_of_range", { ...pooled, entryKobo: kobo(20_000) }],
  ["host prize below the smallest", "host_prize_out_of_range", { ...hostCash, hostPoolKobo: kobo(400) }],
  ["host prize above the biggest", "host_prize_out_of_range", { ...hostCash, hostPoolKobo: kobo(600_000) }],
  ["seats above the most", "seats_out_of_range", { ...pooled, maxPlayers: 201 }],
  ["Top 3 with 3 seats", "split_needs_seats", { ...pooled, split: "60_30_10", maxPlayers: 3 }],
  ["goods from someone who isn't a verified brand", "prize_needs_verified_brand", goods],
];
for (const [label, error, body] of refusals) {
  const r = await call("tunde", "POST", "/parties", body);
  ok(r.status === 422 && r.body.error === error, `${label} → 422 ${error} (got ${r.status} ${JSON.stringify(r.body)})`);
}
const twoPrizes = await call(JOLLOF, "POST", "/parties", { ...goods, places: goods.places.slice(0, 2) });
ok(twoPrizes.status === 422 && twoPrizes.body.error === "prizes_incomplete", `Top 3 goods with two prizes → prizes_incomplete (got ${JSON.stringify(twoPrizes.body)})`);
const half = await call("tunde", "POST", "/parties", { ...pooled, entryKobo: 7_550 });
ok(half.status === 400, `an entry that isn't whole naira is refused (${half.status})`);

console.log("\n==== pooled, custom entry ====");
const p = await api("tunde", "POST", "/parties", pooled);
ok(p.entryKobo === kobo(750) && p.splitId === "70_30", "a ₦750 entry and 70/30 are accepted");
// 1 seat × ₦750 = ₦750, less 10% = ₦675 → 70/30
ok(p.playerCount === 0 && p.places.every((x: any) => x.amountKobo === 0), "the host isn't seated: an empty pot");
await api("zee", "POST", `/parties/${p.id}/join`);
const one = await api("zee", "GET", `/parties/${p.id}`);
ok(one.places.map((x: any) => x.amountKobo).join() === [kobo(472.5), kobo(202.5)].join(), `places are the pot right now after the rake (${one.places.map((x: any) => x.amountKobo)})`);

console.log("\n==== leaving a staked party, then the host cancels it ====");
{
  const room = async (h: string) => {
    const r = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId: p.id, devUser: h });
    const seen = { seats: null as any, online: [] as string[], error: null as string | null, closed: null as number | null, phase: null as any };
    r.onMessage(MSG.chatMessage, () => {});
    r.onMessage(MSG.phase, (m: any) => { seen.phase = m; });
    r.onMessage(MSG.seats, (m: any) => { seen.seats = m; });
    r.onMessage(MSG.presence, (m: any) => { seen.online = m.online.map((o: any) => o.handle); });
    r.onMessage(MSG.error, (m: any) => { seen.error = m.error; });
    r.onLeave((code) => { seen.closed = code; });
    return { r, seen };
  };
  await api("kemz", "POST", `/parties/${p.id}/join`);
  const host = await room("tunde");
  const kemz = await room("kemz");
  ok(!!(await waitFor(async () => host.seen.online.includes("kemz"))), "kemz is in the lobby");
  const left = await api("kemz", "POST", `/parties/${p.id}/leave`);
  ok(left.refund.toBonusKobo + left.refund.toCashKobo === kobo(750) && left.seats.taken === 1 && left.potKobo === kobo(750), `kemz left with the whole ₦750 back (${JSON.stringify(left.refund)})`);
  ok((await partyNetKobo(await userId("kemz"), p.id)) === 0, "the ledger nets to zero for kemz in this party");
  ok(!!(await waitFor(async () => kemz.seen.closed !== null)) && kemz.seen.error === LEFT_PARTY, `kemz's own connection was told and closed (${kemz.seen.error}, ${kemz.seen.closed})`);
  ok(!!(await waitFor(async () => host.seen.seats?.taken === 1 && !host.seen.online.includes("kemz"))), `the lobby shows one seat taken and kemz gone (${JSON.stringify(host.seen.seats)})`);
  ok((await api("kemz", "POST", `/parties/${p.id}/leave`)).replayed === true, "leaving again is a no-op");
  ok((await call("tunde", "POST", `/parties/${p.id}/leave`)).body.error === "host_must_cancel", "the host can't leave");

  await api("ada.o", "POST", `/parties/${p.id}/join`);
  ok(!!(await waitFor(async () => host.seen.seats?.taken === 2)), `joining updates the lobby's seat count too (${JSON.stringify(host.seen.seats)})`);
  const ada = await room("ada.o");
  ok((await call("ada.o", "POST", `/parties/${p.id}/cancel`)).status === 403, "a player can't cancel the host's party");
  const cancelled = await api("tunde", "POST", `/parties/${p.id}/cancel`, { reason: "sim: change of plans" });
  ok(cancelled.refunded.seats === 2 && cancelled.refunded.toBonusKobo + cancelled.refunded.toCashKobo === 2 * kobo(750), `the host cancelled: both seats refunded (${JSON.stringify(cancelled.refunded)})`);
  const told = "The host cancelled this party. Your entry is back in your wallet.";
  ok(!!(await waitFor(async () => ada.seen.closed !== null)) && ada.seen.phase?.by === "host" && ada.seen.phase?.message === told, `the room told ada and closed (${ada.seen.closed}: ${ada.seen.phase?.message})`);
  ok(ada.seen.closed === 4410, "with the host-cancelled close code");
  for (const h of ["ada.o", "zee"]) ok((await partyNetKobo(await userId(h), p.id)) === 0, `${h} nets to zero in this party`);
  ok((await api("tunde", "POST", `/parties/${p.id}/cancel`)).replayed === true, "cancelling again is a no-op");
  const after = await api("ada.o", "GET", `/parties/${p.id}`);
  ok(after.cancellation?.reason === "host_cancelled" && !JSON.stringify(after).includes("sim: change of plans"), `the party says why it was cancelled, never the host's note (${JSON.stringify(after.cancellation)})`);
}

console.log("\n==== free: entry 0, no prize, bragging rights ====");
const totalOf = async (h: string) => { const w = (await api(h, "GET", "/me")).wallet; return w.cashKobo + w.bonusKobo as number; };
const [tundeBefore, adaBefore] = [await totalOf("tunde"), await totalOf("ada.o")];
const f = await api("tunde", "POST", "/parties", free);
ok(f.entryKobo === 0 && f.places.every((x: any) => x.amountKobo === 0), "anyone can create a party with entry 0 and nothing to win (below the entry minimum is fine at 0)");
const freeTop3TwoSeats = await call("tunde", "POST", "/parties", { ...free, split: "60_30_10", maxPlayers: 2 });
ok(freeTop3TwoSeats.status === 201, `a free party's split is ignored: Top 3 with 2 seats is accepted (${freeTop3TwoSeats.status} ${JSON.stringify(freeTop3TwoSeats.body.error ?? "")})`);
for (const who of ["ada.o", "kemz"]) await api(who, "POST", `/parties/${f.id}/join`);
ok(!!(await settleWith(f.id, ["ada.o", "kemz"])), "the free party settled");
ok((await partyNetKobo(await userId("ada.o"), f.id)) === 0 && (await totalOf("ada.o")) === adaBefore && (await totalOf("tunde")) === tundeBefore, "no money moved for anyone: no entry, no rake, no prize");

console.log("\n==== host cash prize and the fee: held, paid by place, released on cancel ====");
const limits = await setPartyLimits(FEE, "a 5% platform fee");
const fee = platformFeeKobo({ funding: "host", prizeKind: "cash", hostPoolKobo: kobo(10_000) }, limits);
ok(fee === kobo(500) && (await api<PartyLimitsResponse>(CASH_HOST, "GET", "/parties/limits")).limits.feeBps === FEE.feeBps, `an admin sets a 5% fee: ₦500 on a ₦10,000 prize, shown to the builder (${fee})`);
const before = await cashOf(CASH_HOST);
const h = await api(CASH_HOST, "POST", "/parties", hostCash);
ok((await cashOf(CASH_HOST)) === before - kobo(10_000) - fee, "the full prize plus the fee is held from the host's cash at creation");
ok(h.places.map((x: any) => x.amountKobo).join() === [kobo(7_000), kobo(3_000)].join(), "places show 1st ₦7,000 · 2nd ₦3,000 (the fee is on top, not taken from them)");
for (const who of [CASH_A, CASH_B]) await api(who, "POST", `/parties/${h.id}/join`);
const kidJoin = await call(KID, "POST", `/parties/${h.id}/join`);
ok(kidJoin.status === 403 && kidJoin.body.error === "age_restricted", `an under-18 can't join a cash prize party (${kidJoin.status} ${kidJoin.body.error})`);
const unsaidJoin = await call(UNSAID, "POST", `/parties/${h.id}/join`);
ok(unsaidJoin.status === 403 && unsaidJoin.body.error === "age_confirmation_required", `nor someone who hasn't given a date of birth (${unsaidJoin.body.error})`);
ok(!!(await settleWith(h.id, [CASH_B, CASH_A])), "the host cash party settled");
ok((await partyNetKobo(await userId(CASH_B), h.id)) === kobo(7_000), "1st got ₦7,000");
ok((await partyNetKobo(await userId(CASH_A), h.id)) === kobo(3_000), "2nd got ₦3,000");
ok((await partyNetKobo(await userId(CASH_HOST), h.id)) === -(kobo(10_000) + fee), "the host paid exactly the prize and the fee");
const [feeEntry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_fee:${h.id}`));
ok(feeEntry?.amountKobo === fee && feeEntry.type === "party_fee", `the fee went to the treasury at settlement (${feeEntry?.amountKobo})`);
const rake = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_rake:${h.id}`));
ok(rake.length === 0, "no rake on a host's prize");
ok((await db.select().from(heldPrizes).where(eq(heldPrizes.partyId, h.id))).length === 0, "winners with no link to the host aren't held");

const beforeCancel = await cashOf(CASH_HOST);
const c = await api(CASH_HOST, "POST", "/parties", hostCash);
ok((await cashOf(CASH_HOST)) === beforeCancel - kobo(10_000) - fee, "a second one holds the prize and the fee again");
// Due now, so the early start job isn't skipped as one for a start that has moved (EARLY_JOB_SLACK_MS).
await db.update(parties).set({ startsAt: new Date() }).where(eq(parties.id, c.id));
await partyJobs.add("start", { kind: "start", partyId: c.id }, { jobId: `stakes-sim-start-${c.id}` });
const cancelled = await waitFor(async () => (await db.select({ status: parties.status }).from(parties).where(eq(parties.id, c.id)))[0]?.status === "cancelled", { tries: 40 });
ok(!!cancelled, "a host cash party with nobody in is cancelled at start");
ok((await cashOf(CASH_HOST)) === beforeCancel, "the held prize and fee are released in full on cancel");
ok((await partyNetKobo(await userId(CASH_HOST), c.id)) === 0, "the cancelled party nets the host zero");
ok((await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_fee:${c.id}`))).length === 0, "and no fee is taken");

console.log("\n==== the linked-winner hold: the host's contact wins ====");
await makeContacts(LINK_HOST, FRIEND);
const linked = await api(LINK_HOST, "POST", "/parties", partyBody("Stakes sim linked", { ...hostCashPrize(kobo(2_000)), maxPlayers: 4 }));
for (const who of [FRIEND, OTHER]) await api(who, "POST", `/parties/${linked.id}/join`);
const friendCash = await cashOf(FRIEND);
ok(!!(await settleWith(linked.id, [FRIEND, OTHER])), "the party settled, the host's contact first");
const [held] = await db.select().from(heldPrizes).where(eq(heldPrizes.partyId, linked.id));
ok(held?.userId === (await userId(FRIEND)) && held.status === "held" && held.amountKobo === kobo(2_000) && held.evidence.links.includes("contact"), `the friend's prize is held, with the link (${JSON.stringify(held?.evidence)})`);
ok((await cashOf(FRIEND)) === friendCash && (await partyNetKobo(await userId(FRIEND), linked.id)) === 0, "credited into their prize hold, not their cash");
const [alert] = held ? await db.select().from(adminAlerts).where(eq(adminAlerts.dedupeKey, `prize_held:${held.id}`)) : [];
ok(alert?.kind === "prizes.linked_winner_held" && alert.severity === "warning", "a warning alert is raised");
const queue = await api(SIM_ADMIN, "GET", "/admin/party-templates/held-prizes?status=held");
ok(queue.prizes.some((x: any) => x.id === held?.id), "it's on the admins' held-prize queue");
const byHost = await call(LINK_HOST, "POST", `/admin/party-templates/held-prizes/${held?.id}/clear`, { reason: "sim: my friend won fair" });
ok(byHost.status === 403 && byHost.body.error === "own_transaction", `the host can't clear it (${byHost.status} ${byHost.body.error})`);
const byWinner = await call(FRIEND, "POST", `/admin/party-templates/held-prizes/${held?.id}/clear`, { reason: "sim: I won fair" });
ok(byWinner.status === 403 && byWinner.body.error === "own_transaction", "nor can the winner");
const noReason = await call(SIM_ADMIN, "POST", `/admin/party-templates/held-prizes/${held?.id}/clear`, {});
ok(noReason.status === 400, "clearing needs a reason");
const cleared = await api(SIM_ADMIN, "POST", `/admin/party-templates/held-prizes/${held?.id}/clear`, { reason: "sim: checked, a fair win" });
ok(cleared.prize.status === "cleared" && cleared.replayed === false, "one admin clears it");
ok((await cashOf(FRIEND)) === friendCash + kobo(2_000), "the prize moves into the friend's cash");
ok((await api(SIM_ADMIN, "POST", `/admin/party-templates/held-prizes/${held?.id}/clear`, { reason: "sim: again" })).replayed === true && (await cashOf(FRIEND)) === friendCash + kobo(2_000), "clearing again is a replay: nothing moves twice");

console.log("\n==== brand goods: three places, one fulfilment each ====");
const g = await api(JOLLOF, "POST", "/parties", goods);
ok(g.prizeKind === "product" && g.places.length === 3 && g.places[0].text === "A PlayStation 5" && g.places[0].valueKobo === kobo(900_000), "the three prizes come back by place");
for (const who of ["tunde", "ada.o", "kemz"]) await api(who, "POST", `/parties/${g.id}/join`);
ok(!!(await settleWith(g.id, ["ada.o", "kemz", "tunde"])), "the goods party settled");
const awarded = await db.select().from(prizeFulfilments).where(eq(prizeFulfilments.partyId, g.id)).orderBy(prizeFulfilments.place);
ok(awarded.length === 3 && awarded.every((f) => f.status === "awarded"), "one fulfilment per winning place, each awarded");
ok(awarded[0].winnerUserId === (await userId("ada.o")) && awarded[0].prizeText === "A PlayStation 5" && awarded[0].prizeValueKobo === kobo(900_000), "1st gets the PlayStation, its value copied in");
ok(awarded[2].winnerUserId === (await userId("tunde")) && awarded[2].prizeText === "A branded hoodie", "3rd gets the hoodie");
ok((await partyNetKobo(await userId("jollofrepublic"), g.id)) === 0, "goods move no money");

console.log("\n==== start now: the host starts early once enough are in ====");
{
  const sn = await api("tunde", "POST", "/parties", free);
  await api("ada.o", "POST", `/parties/${sn.id}/join`);
  const alone = await call("tunde", "POST", `/parties/${sn.id}/start-now`);
  ok(alone.status === 409 && alone.body.error === "not_enough_players", `one player in: refused with the counts (${JSON.stringify(alone.body)})`);
  const lobby = (await api("tunde", "GET", `/parties/${sn.id}`)).hostLobby;
  ok(lobby?.startNow.allowed === false && lobby.startNow.refusal === "not_enough_players", `the host's lobby says why Start now is off (${JSON.stringify(lobby?.startNow)})`);
  ok((await api("ada.o", "GET", `/parties/${sn.id}`)).hostLobby === null, "players never see the host's lobby tools");
  await api("kemz", "POST", `/parties/${sn.id}/join`);
  const started = await api("tunde", "POST", `/parties/${sn.id}/start-now`);
  const lead = new Date(started.startsAt).getTime() - Date.now();
  ok(!started.replayed && lead > 0 && lead <= 61_000, `two in: it starts in the countdown (${Math.round(lead / 1000)}s)`);
  ok((await call("ada.o", "POST", `/parties/${sn.id}/start-now`)).status === 403, "a player can't start it");
  ok((await api("tunde", "POST", `/parties/${sn.id}/start-now`)).replayed === true, "a second tap is the same start");
  await api("tunde", "POST", `/parties/${sn.id}/cancel`, {}); // inside the lock the host can still cancel: leave nothing running
}

console.log("\n==== nobody has the room open at the start: the round still runs ====");
{
  // Ops testing, Dec 2026: rooms were only made by a join, so this party had no room and was refunded as "technical".
  const empty = await api("tunde", "POST", "/parties", free);
  for (const h of ["ada.o", "kemz"]) await api(h, "POST", `/parties/${empty.id}/join`);
  await promoteStart(empty.id);
  // Every question runs its full clock with nobody answering (three questions, a little under 30 s each), then settles.
  const ended = await waitFor(async () => {
    const [p] = await db.select({ status: parties.status, code: parties.cancelCode }).from(parties).where(eq(parties.id, empty.id));
    return p && (p.status === "finished" || p.status === "cancelled") ? p : null;
  }, { tries: 300 });
  ok(ended?.status === "finished", `it played out and settled with nobody connected (${JSON.stringify(ended)})`);
  const played = await db.select({ status: partyQuestions.status }).from(partyQuestions).where(eq(partyQuestions.partyId, empty.id));
  ok(played.length === 3 && played.every((q) => q.status === "played"), `every question was played (${played.map((q) => q.status).join(", ")})`);
}

} catch (e) {
  ok(false, `sim:stakes stopped: ${(e as Error).stack ?? e}`);
} finally {
  await putBack();
  await closeQueues(partyJobs);
  await sql.end();
}
console.log(failureCount() ? `\n${failureCount()} check(s) failed` : "\nall stakes checks passed");
process.exit(failureCount() ? 1 : 0);
