/**
 * Admin essentials end to end, against the running stack (roadmap 5a):
 *
 * 1. A live party with a host's cash prize where every player flags a question until the room voids it, and one flags
 *    another as inappropriate; then an admin bans the player who's winning. They're dropped from the room, can't
 *    rejoin or use the API, and settlement skips them for the prize.
 * 2. Flagged questions (ADR 0020 §8): the voided one and the inappropriate one in the admin's view, each with its
 *    flags and its item in the moderation queue (the host as its subject); the admin dismisses one with a reason.
 * 3. An admin cancels a live party: asked twice, cancelled once, the host's prize released through the worker.
 * 4. Roles and Contestly (19 Dec 2026): tunde (DEV_ADMIN_HANDLES' first, a super admin) in the admins list, a sim's
 *    account refused a role, tunde on the Contestly team hosting as Contestly, a cash prize funded from platform money
 *    within the limits (set, then put back), its cancel refunding it, and the team place put back as it was.
 * Every action is in the admin log with its reason.
 *
 * TEST-ONLY: reads correct answers from Postgres to drive its players. Run with the stack up: npm run sim:admin
 */
import { randomBytes } from "node:crypto";
import { Client, type Room } from "colyseus.js";
import { eq } from "drizzle-orm";
import { db, ensurePlatformBrand, partyQuestions, sql } from "@contestly/db";
import { MSG, PARTY_ROOM, kobo, type QuestionFormat } from "@contestly/shared";
import { promoteStart, putBack, putBackLater, RT, api, call, confirmAdults, correctAnswer, failureCount, hostCashPrize, ok, partyBody, partyNetKobo, sleep, waitFor, wrongAnswer } from "./sim-lib.js";

const tag = randomBytes(3).toString("hex");
const ADMIN = "tunde"; // any dev user passes requireAdmin in AUTH_MODE=dev
const h = (name: string) => `adm.${tag}.${name}`;
const [HOST, WINNER, P3, P4, HOST2, P5, P6] = ["host", "win", "p3", "p4", "host2", "p5", "p6"].map(h);
const PRIZE = kobo(500);

const userId = async (handle: string) => (await api(handle, "GET", "/me")).id as string;
const ids = new Map<string, string>();
for (const p of [HOST, WINNER, P3, P4, HOST2, P5, P6]) ids.set(p, await userId(p));

for (const host of [HOST, HOST2]) await api(host, "POST", "/wallet/dev-topup", { nairaAmount: 1000 });
// Cash prize parties are 18+ to host and to join (ADR 0018 §9).
await confirmAdults(HOST, WINNER, P3, P4, HOST2, P5, P6);

/** A party with a host's ₦500 cash prize (winner takes all) and three questions of the host's own. */
async function createParty(host: string, title: string) {
  const p = await api(host, "POST", "/parties", partyBody(title, { ...hostCashPrize(PRIZE) }));
  return p.id as string;
}
const startNow = promoteStart;
const partyQuestion = async (id: string) => (await db.select().from(partyQuestions).where(eq(partyQuestions.id, id)))[0];
/** A room the server already closed never resolves leave(); don't wait on it. */
const leave = (r: Room) => Promise.race([r.leave().catch(() => {}), sleep(500)]);
const partyStatus = async (partyId: string) => (await api(ADMIN, "GET", `/admin/parties/${partyId}`)).party.status as string;

try {
  // ================================================================ 1. flag → void, then ban mid-party
  console.log("\n==== a live party: a question voided by flags, then the leader banned ====");
  const partyA = await createParty(HOST, `Admin sim ban ${tag}`);
  for (const p of [WINNER, P3, P4]) await api(p, "POST", `/parties/${partyA}/join`);

  let voidedQuestionId = "";
  let inappropriateId = "";
  let winnerClosedWith = 0;
  let bannedNoticeSeen = false;
  let resolveFinal!: (rows: any[]) => void;
  const final = new Promise<any[]>((r) => (resolveFinal = r));
  let bannedAt = 0;
  const rooms = new Map<string, Room>();
  for (const p of [HOST, WINNER, P3, P4]) {
    const room = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId: partyA, devUser: p });
    rooms.set(p, room);
    for (const t of [MSG.reveal, MSG.standings, MSG.chatMessage, MSG.phase, MSG.presence, MSG.questionVoided]) room.onMessage(t, () => {});
    room.onMessage(MSG.error, (e: any) => { if (p === WINNER && e?.error === "account_banned") bannedNoticeSeen = true; });
    if (p === WINNER) room.onLeave((code) => { winnerClosedWith = code; });
    room.onMessage(MSG.finalStandings, (f: any) => { if (p === HOST) resolveFinal(f.rows); });
    room.onMessage(MSG.question, async (view: any) => {
      const q = await partyQuestion(view.questionId);
      const format = q.format as QuestionFormat;
      if (p === HOST) {
        // The host watches; the beats still reach them. Once the winner has points on the board (the third
        // question), the admin bans them.
        if (view.idx === 2 && !bannedAt) {
          await sleep(800);
          bannedAt = Date.now();
          const missing = await call(ADMIN, "POST", `/admin/users/${ids.get(WINNER)}/ban`, {});
          ok(missing.status === 400, "a ban needs a reason");
          const ban = await api(ADMIN, "POST", `/admin/users/${ids.get(WINNER)}/ban`, { reason: "sim: cheating reported" });
          ok(!!ban.user.bannedAt && ban.user.banReason === "sim: cheating reported", "the admin bans the leader, with a reason");
        }
        return;
      }
      if (view.idx === 0) {
        // All three players flag the first question: past the threshold (30%, at least 3), the room voids it.
        room.send(MSG.flag, { questionId: view.questionId, reason: "wrong_answer" });
        voidedQuestionId = view.questionId;
        return;
      }
      // One player finds the second question inappropriate: one flag, below the threshold, but it's queued for review.
      if (view.idx === 1 && p === P4) {
        room.send(MSG.flag, { questionId: view.questionId, reason: "inappropriate" });
        inappropriateId = view.questionId;
      }
      // The winner answers right and fast; everyone else wrong.
      setTimeout(() => room.send(MSG.answer, p === WINNER ? correctAnswer(format, q.payload) : wrongAnswer(format, q.payload)), 300);
    });
  }
  await startNow(partyA);
  console.log("3 players and the watching host in the room; playing (~60s)…");
  const rows = await Promise.race([final, sleep(180_000).then(() => { throw new Error("party A timed out"); })]);

  ok(!!voidedQuestionId && (await partyQuestion(voidedQuestionId)).status === "voided", "the flagged question was voided for the room");
  ok(bannedNoticeSeen && winnerClosedWith === 4403, `the banned player was told and dropped from the room (close ${winnerClosedWith})`);
  const rejoin = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId: partyA, devUser: WINNER }).then(() => "joined", (e: Error) => e.message);
  ok(rejoin.includes("account_banned"), `and can't get back in (${rejoin})`);
  const me = await call(WINNER, "GET", "/me");
  ok(me.status === 403 && me.body.error === "account_banned", "nor use the API");
  const create = await call(WINNER, "POST", "/parties", {});
  ok(create.status === 403 && create.body.error === "account_banned", "nor host");

  await waitFor(async () => (await partyStatus(partyA)) === "finished", { tries: 40 });
  const detailA = await api(ADMIN, "GET", `/admin/parties/${partyA}`);
  const winnerRow = detailA.players.find((x: any) => x.person.id === ids.get(WINNER));
  const paid = detailA.players.filter((x: any) => (x.prizeKobo ?? 0) > 0);
  ok(rows.find((r: any) => r.userId === ids.get(WINNER))?.rank === 1 && winnerRow.banned, "the banned player still tops the board…");
  ok(!winnerRow.prizeKobo && paid.length === 1 && paid[0].person.id !== ids.get(WINNER) && paid[0].prizeKobo === PRIZE, `…but the host's prize went to the best player in good standing (${paid[0]?.person.handle})`);
  ok(detailA.questions.voided >= 1 && detailA.questions.flags >= 3, "the party detail shows the void and its flags (never the questions)");
  for (const r of rooms.values()) await leave(r);

  // ================================================================ 2. flagged questions
  console.log("\n==== flagged questions: the void and the inappropriate flag ====");
  const voidedList = await api(ADMIN, "GET", "/admin/questions/flagged?view=voided&limit=50");
  const voided = voidedList.questions.find((q: any) => q.id === voidedQuestionId);
  ok(voided?.flags?.wrong_answer === 3 && !!voided.voided && voided.party.id === partyA && voided.host.id === ids.get(HOST) && typeof voided.question === "string" && voided.correctIndex >= 0,
    `the voided question is in the admin's voided view: its flags, the void, its party, its host and the question as written (${JSON.stringify(voided?.flags)})`);
  const flaggedList = await api(ADMIN, "GET", "/admin/questions/flagged?view=flagged&limit=50");
  const rude = flaggedList.questions.find((q: any) => q.id === inappropriateId);
  ok(rude?.flags?.inappropriate === 1 && rude.voided === null && !voidedList.questions.some((q: any) => q.id === inappropriateId), "one inappropriate flag lists the question as flagged, not voided");
  const queue = await api(ADMIN, "GET", "/admin/moderation?type=party_question&limit=100");
  const voidItem = queue.items.find((i: any) => i.refId === voidedQuestionId);
  const rudeItem = queue.items.find((i: any) => i.refId === inappropriateId);
  ok(!!voidItem && voidItem.id === voided?.moderationItemId && !!rudeItem && rudeItem.id === rude?.moderationItemId, "both are in the moderation queue as party questions, linked from the flagged view");
  ok((await call(ADMIN, "POST", `/admin/moderation/${rudeItem?.id}/actions`, { action: "dismiss" })).status === 400, "dismissing needs a reason");
  await api(ADMIN, "POST", `/admin/moderation/${rudeItem?.id}/actions`, { action: "dismiss", reason: "sim: nothing inappropriate in it" });
  const dismissed = await api(ADMIN, "GET", `/admin/moderation/${rudeItem?.id}`);
  ok(dismissed.item?.status === "dismissed" || dismissed.status === "dismissed", "an admin dismisses the inappropriate flag, with a reason");
  ok((await api(ADMIN, "GET", "/admin/questions/flagged?view=voided&limit=50")).questions.some((q: any) => q.id === voidedQuestionId), "the void stays on the record");

  // ================================================================ 3. cancel a live party
  console.log("\n==== cancel a live party: refunds through the worker, once ====");
  const partyB = await createParty(HOST2, `Admin sim cancel ${tag}`);
  for (const p of [P5, P6]) await api(p, "POST", `/parties/${partyB}/join`);
  let cancelledSeen = false;
  let firstQuestion!: () => void;
  const started = new Promise<void>((r) => (firstQuestion = r));
  const roomsB: Room[] = [];
  for (const p of [HOST2, P5, P6]) {
    const room = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId: partyB, devUser: p });
    roomsB.push(room);
    for (const t of [MSG.reveal, MSG.standings, MSG.chatMessage, MSG.presence, MSG.error]) room.onMessage(t, () => {});
    room.onMessage(MSG.phase, (m: any) => { if (m?.phase === "cancelled") cancelledSeen = true; });
    room.onMessage(MSG.question, () => firstQuestion());
  }
  await startNow(partyB);
  await Promise.race([started, sleep(60_000).then(() => { throw new Error("party B never started"); })]);
  ok((await partyStatus(partyB)) === "live", "the party is live");
  const noReason = await call(ADMIN, "POST", `/admin/parties/${partyB}/cancel`, {});
  ok(noReason.status === 400, "a cancel needs a reason");
  const [c1, c2] = await Promise.all([
    api(ADMIN, "POST", `/admin/parties/${partyB}/cancel`, { reason: "sim: broken questions" }),
    api(ADMIN, "POST", `/admin/parties/${partyB}/cancel`, { reason: "sim: broken questions" }),
  ]);
  ok([c1.replayed, c2.replayed].filter((r) => !r).length === 1, "asked twice at once: one cancel, one replay");
  ok(!!(await waitFor(async () => (await partyStatus(partyB)) === "cancelled")), "the worker cancelled it");
  ok(!!(await waitFor(async () => cancelledSeen)), "the room was told");
  ok((await partyNetKobo(ids.get(HOST2)!, partyB)) === 0, "the host's held prize was released in full");
  for (const p of [P5, P6]) ok((await partyNetKobo(ids.get(p)!, partyB)) === 0, `${p.split(".").pop()} paid nothing and won nothing`);
  const detailB = await api(ADMIN, "GET", `/admin/parties/${partyB}`);
  const refunds = detailB.settlement.byType.find((t: any) => t.type === "party_refund");
  ok(!!refunds && detailB.actions.filter((a: any) => a.action === "party.cancel").length === 1, `the release in its settlement, one logged cancel (${JSON.stringify(detailB.settlement.byType)})`);
  ok((await api(ADMIN, "POST", `/admin/parties/${partyB}/cancel`, { reason: "again" })).status === "cancelled", "asking again later is a no-op");
  for (const r of roomsB) await leave(r);

  // ================================================================ roles and Contestly
  const admins = await api(ADMIN, "GET", "/admin/admins");
  ok(admins.admins.some((a: any) => a.handle === ADMIN && a.role === "super_admin") && admins.superAdminCount >= 1, `${ADMIN} is a super admin (run npm run db:dev-admins after migrating)`);
  const refused = await call(ADMIN, "PUT", `/admin/users/${ids.get(P3)}/role`, { role: "admin", reason: "sim" });
  ok(refused.status === 409 && (refused.body as any).details?.why === "sim", "a sim's account can't hold a role");
  await ensurePlatformBrand("sim:admin");
  const adminId = await userId(ADMIN);
  const wasOnTeam = (await api(ADMIN, "GET", "/admin/brands/contestly/team")).team.some((m: any) => m.id === adminId);
  if (!wasOnTeam) {
    await api(ADMIN, "PUT", `/admin/brands/contestly/team/${adminId}`, { action: "add", reason: "sim: host as Contestly" });
    putBackLater("the Contestly team", () => api(ADMIN, "PUT", `/admin/brands/contestly/team/${adminId}`, { action: "remove", reason: "sim: put back" }));
  }
  const limitsBefore = (await api(ADMIN, "GET", "/admin/official-prizes")).config;
  await api(ADMIN, "PUT", "/admin/official-prizes", { config: { maxPrizePerPartyKobo: kobo(2_000), monthlyBudgetKobo: kobo(1_000_000) }, reason: "sim: a Contestly prize" });
  putBackLater("Contestly's prize limits", () => api(ADMIN, "PUT", "/admin/official-prizes", { config: limitsBefore, reason: "sim: put back" }));
  const asContestly = { person: ADMIN, brand: "contestly" };
  const over = await call(asContestly, "POST", "/parties", partyBody(`Contestly over ${tag}`, hostCashPrize(kobo(3_000))));
  ok(over.status === 403 && (over.body as any).details?.limit === "per_party", `over the per-party limit is refused (${JSON.stringify(over.body)})`);
  const spentBefore = (await api(ADMIN, "GET", "/admin/official-prizes")).spentKobo;
  const official = await api(asContestly, "POST", "/parties", partyBody(`Contestly cash ${tag}`, hostCashPrize(kobo(1_000))));
  const view = await api(ADMIN, "GET", "/admin/official-prizes");
  ok(view.spentKobo === spentBefore + kobo(1_000) && view.parties.some((x: any) => x.id === official.id && x.publishedBy.handle === ADMIN), "funded from platform money, listed with who published it");
  await api(ADMIN, "POST", `/parties/${official.id}/cancel`, {});
  ok((await api(ADMIN, "GET", "/admin/official-prizes")).spentKobo === spentBefore, "cancelling gives it back");

  // ================================================================ the log
  const log = await api(ADMIN, "GET", `/admin/actions?targetId=${ids.get(WINNER)}`);
  ok(log.actions[0]?.action === "user.ban" && log.actions[0].reason === "sim: cheating reported", "the ban is in the admin log with its reason");
  const unban = await api(ADMIN, "POST", `/admin/users/${ids.get(WINNER)}/unban`, { reason: "sim: tidy up" });
  ok(unban.user.bannedAt === null && (await call(WINNER, "GET", "/me")).status === 200, "unban lets them back in");
} finally {
  await sql.end();
}

console.log(failureCount() ? `\n${failureCount()} check(s) failed` : "\nall admin checks passed");
await putBack();
process.exit(failureCount() ? 1 : 0);
