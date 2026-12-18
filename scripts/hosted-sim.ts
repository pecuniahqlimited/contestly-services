/**
 * Host-written questions end to end (ADR 0020), fresh people against the running stack:
 *
 * 1. Templates: an admin saves a new template version (with a reason) and the builder reads it from GET /party-templates.
 * 2. The fee: an admin sets a platform fee in the party limits (put back after); the builder sees it.
 * 3. Publish: the host starts from the template, marks every answer, edits a question and publishes a host-funded cash
 *    party; a profane question is refused naming its index; the prize plus the fee is held from the host's cash.
 * 4. The set: the host's team reads, edits, adds, deletes and reorders it while the party is open; nobody else can read
 *    it, party detail never shows it, and the host can't join.
 * 4b. My questions and my templates (ADR 0021): every published question is in the host's bank with how often it was
 *    used, private to them; the party's set saves as their template, and a new party publishes from it.
 * 5. Play: three players in the room with the host watching; all three flag one question until it's voided for everyone
 *    (no replacement), which puts it in the moderation queue and in the admin's flagged questions.
 * 6. Settle: the prize paid by place, the fee to the treasury, nothing left in the pot.
 *
 * TEST-ONLY: reads right answers straight from Postgres to drive its players, and saves admin config (put back as it
 * found it before exit, even on failure). Run with the stack up (npm run infra:up && npm run dev): npm run sim:hosted
 */
import { Client, type Room } from "colyseus.js";
import { and, eq } from "drizzle-orm";
import { db, ledgerAccounts, ledgerEntries, moderationItems, parties, partyQuestions, sql, users } from "@contestly/db";
import { closeQueues, partyQueue } from "@contestly/queue";
import { MSG, PARTY_ROOM, kobo, platformFeeKobo, type PartyLimitsResponse } from "@contestly/shared";
import {
  RT, SIM_ADMIN, SIM_CATEGORY, api, call, confirmAdults, failureCount, hostCashPrize, inMinutes, ok, partyNetKobo, promoteStart, putBack, putBackLater, setPartyLimits, sleep, waitFor,
} from "./sim-lib.js";

const RUN = Date.now().toString(36).slice(-5);
// Fresh people each run, so nobody is linked to the host (played together before) and the prize isn't held.
const HOST = `hs.host.${RUN}`;
const PLAYERS = [`hs.ada.${RUN}`, `hs.bayo.${RUN}`, `hs.chi.${RUN}`];
const TEMPLATE_ID = `sim-hosted-${RUN}`;
const PRIZE = kobo(2_000);
const FEE = { feeBps: 1_000, feeMinKobo: kobo(100), feeMaxKobo: kobo(5_000) };
/** The question (play order) every player flags until it's voided. */
const VOID_IDX = 1;

await api(HOST, "POST", "/wallet/dev-topup", { nairaAmount: 10_000 });
const ids = new Map<string, string>();
for (const h of [HOST, ...PLAYERS]) ids.set(h, (await api(h, "GET", "/me")).id);
// A cash prize party is 18+ to host and to join (ADR 0018 §9).
await confirmAdults(HOST, ...PLAYERS);
const handleOf = (id: string) => [...ids.entries()].find(([, v]) => v === id)?.[0] ?? id;
const cashOf = async (h: string) => (await api(h, "GET", "/me")).wallet.cashKobo as number;
const rooms: Room[] = [];

try {
  // ---- 1. a template version -----------------------------------------------------------------
  console.log("==== 1. templates ====");
  const current = await api(SIM_ADMIN, "GET", "/admin/party-templates");
  const template = {
    id: TEMPLATE_ID, name: "Sim game night", pitch: "A quick round for the sims", occasion: "game-night", hidden: false, sample: true,
    cover: { color: "#3355FF", emoji: "🎲" }, secondsPerQuestion: 5,
    questions: [
      { question: "Which city is Nigeria's capital?", options: ["Lagos", "Abuja", "Kano", "Ibadan"] },
      { question: "Which river joins the Niger at Lokoja?", options: [] },
      { question: "Which year did Nigeria become independent?", options: ["1957", "1960", "1963", "1966"] },
      { question: "Who is [name]'s favourite musician?", options: [] },
    ],
  };
  const config = { ...current.config, templates: [...current.config.templates, template] };
  ok((await call(SIM_ADMIN, "PUT", "/admin/party-templates", { config })).status === 400, "saving a template version needs a reason");
  putBackLater(`the party template config (version ${current.version})`, () => api(SIM_ADMIN, "PUT", "/admin/party-templates", { config: current.config, reason: `sim:hosted ${RUN}: put back` }));
  const saved = await api(SIM_ADMIN, "PUT", "/admin/party-templates", { config, reason: `sim:hosted ${RUN}: a template to build from` });
  ok(saved.version === current.version + 1, `saved as version ${saved.version}`);
  const offered = await api(HOST, "GET", "/party-templates");
  const mine = offered.templates.find((t: any) => t.id === TEMPLATE_ID);
  ok(offered.version === saved.version && mine?.questions.length === 4 && mine.questions[1].options.length === 0 && mine.questions[0].options.length === 4,
    "the builder is offered it: its questions, suggested options where the admin gave them");
  ok(!mine?.questions.some((q: any) => "correctIndex" in q), "a template never says which option is right: the host marks it");

  // ---- 2. the fee ----------------------------------------------------------------------------
  console.log("\n==== 2. the platform fee ====");
  const limits = await setPartyLimits(FEE, "a 10% platform fee");
  ok(limits.feeBps === FEE.feeBps && limits.entriesEnabled === false, "an admin sets a 10% fee (₦100 to ₦5,000); entries stay off");
  const seen = await api<PartyLimitsResponse>(HOST, "GET", "/parties/limits");
  ok(seen.limits.feeBps === FEE.feeBps && seen.limits.feeMinKobo === FEE.feeMinKobo && seen.hostPrizeCapKobo > 0, "the builder sees the fee and the host's prize cap");
  const fee = platformFeeKobo({ funding: "host", prizeKind: "cash", hostPoolKobo: PRIZE }, seen.limits);
  ok(fee === kobo(200), `a ₦2,000 prize carries a ₦200 fee (${fee})`);

  // ---- 3. publish from the template ------------------------------------------------------------
  console.log("\n==== 3. publish ====");
  // The host's own copy: options kept or written, every answer marked, one question edited, the [name] one rewritten.
  const questions = [
    { question: mine.questions[0].question, options: mine.questions[0].options, correctIndex: 1 },
    { question: mine.questions[1].question, options: ["Benue", "Ogun", "Cross", "Kaduna"], correctIndex: 0, explanation: "They meet at Lokoja, in Kogi State." },
    { question: "In which year did Nigeria become independent?", options: mine.questions[2].options, correctIndex: 1 },
    { question: "Who sang the 2016 hit 'Fall'?", options: ["Davido", "Wizkid", "Burna Boy", "Tiwa Savage"], correctIndex: 0 },
  ];
  const body = {
    template: { id: TEMPLATE_ID, version: saved.version }, title: `Hosted sim ${RUN}`, category: SIM_CATEGORY, questions,
    maxPlayers: 6, split: "70_30", visibility: "private", startsAt: inMinutes(30), ...hostCashPrize(PRIZE),
  };
  const unsafe = await call(HOST, "POST", "/parties", { ...body, questions: questions.map((q, i) => (i === 2 ? { ...q, options: ["1957", "1960", "shit", "1966"] } : q)) });
  ok(unsafe.status === 422 && unsafe.body.error === "question_text_unsafe" && unsafe.body.details?.index === 2, `a profane option is refused, naming the question (${unsafe.status} ${JSON.stringify(unsafe.body)})`);
  const unfilled = await call(HOST, "POST", "/parties", { ...body, questions: questions.map((q, i) => (i === 3 ? { ...q, question: mine.questions[3].question } : q)) });
  ok(unfilled.status === 422 && unfilled.body.error === "placeholder_left" && unfilled.body.details?.index === 3 && unfilled.body.details?.placeholder === "[name]",
    `a question still holding the template's [name] is refused, naming it (${unfilled.status} ${JSON.stringify(unfilled.body)})`);
  const tooFew = await call(HOST, "POST", "/parties", { ...body, questions: questions.slice(0, 2) });
  ok(tooFew.status === 400, "fewer than three questions is refused");
  const sameOptions = await call(HOST, "POST", "/parties", { ...body, questions: questions.map((q, i) => (i === 0 ? { ...q, options: ["Lagos", "Lagos", "Kano", "Ibadan"] } : q)) });
  ok(sameOptions.status === 400, "options that repeat are refused");
  const entry = await call(HOST, "POST", "/parties", { ...body, funding: "pooled", entryKobo: kobo(100), hostPoolKobo: 0 });
  ok(entry.status === 422 && entry.body.error === "entries_disabled", `an entry fee is refused while entries are off (${entry.body.error})`);

  const cashBefore = await cashOf(HOST);
  const made = await call(HOST, "POST", "/parties", body);
  ok(made.status === 201, `published (${made.status} ${made.body.error ?? ""})`);
  const partyId: string = made.body.id;
  ok(made.body.questions?.hostWritten === true && made.body.questions.count === 4, "the response discloses host-written questions and how many, never the questions");
  ok(made.body.coverEmoji === "🎲" && made.body.playerCount === 0, "the template's cover, and the host isn't seated");
  ok((await cashOf(HOST)) === cashBefore - PRIZE - fee, "the prize plus the fee is held from the host's cash at creation");
  const [row] = await db.select().from(parties).where(eq(parties.id, partyId));
  ok(row.feeKobo === fee, `the party keeps its fee (${row.feeKobo})`);

  // ---- 4. the host's team and the set ----------------------------------------------------------
  console.log("\n==== 4. the set, while the party is open ====");
  const read = await api(HOST, "GET", `/parties/${partyId}/questions`);
  ok(read.questions.length === 4 && read.questions.every((q: any, i: number) => q.idx === i && q.status === "pending") && read.questions[1].explanation === questions[1].explanation,
    "the host reads the set in play order, right answers and the explanation included");
  const [q0, q1, q2, q3] = read.questions;
  ok((await call(HOST, "PUT", `/parties/${partyId}/questions/${q3.id}`, { ...questions[3], question: "Who sang the 2016 hit 'Fall' (Davido or …)?" })).status === 204, "the host edits a question");
  const badEdit = await call(HOST, "PUT", `/parties/${partyId}/questions/${q3.id}`, { ...questions[3], explanation: "it's shit" });
  ok(badEdit.status === 422 && badEdit.body.error === "question_text_unsafe", "an edit goes through the word list too");
  const unfilledEdit = await call(HOST, "PUT", `/parties/${partyId}/questions/${q3.id}`, { ...questions[3], question: "Who is [name]'s favourite musician?" });
  ok(unfilledEdit.status === 422 && unfilledEdit.body.error === "placeholder_left", "an edit can't put a placeholder back");
  const added = await call(HOST, "POST", `/parties/${partyId}/questions`, { question: "Which ocean is off Nigeria's coast?", options: ["Atlantic", "Indian", "Pacific", "Arctic"], correctIndex: 0 });
  ok(added.status === 201 && added.body.idx === 4, "adds one at the end");
  ok((await call(HOST, "DELETE", `/parties/${partyId}/questions/${added.body.id}`)).status === 204, "and deletes it");
  const partOrder = await call(HOST, "PUT", `/parties/${partyId}/questions/order`, { ids: [q1.id, q0.id, q2.id] });
  ok(partOrder.status === 422 && partOrder.body.error === "order_must_list_every_question", "a new order must list every question");
  ok((await call(HOST, "PUT", `/parties/${partyId}/questions/order`, { ids: [q1.id, q0.id, q2.id, q3.id] })).status === 204, "the host reorders the set");
  const after = await api(HOST, "GET", `/parties/${partyId}/questions`);
  ok(after.questions.map((q: any) => q.id).join() === [q1.id, q0.id, q2.id, q3.id].join() && after.questions[3].question.endsWith("(Davido or …)?"), "the new order and the edit are kept");
  ok((await api(HOST, "GET", `/parties/${partyId}`)).questions.count === 4, "party detail counts four");
  // A set at the floor can't lose one.
  const small = await api(HOST, "POST", "/parties", { ...body, template: undefined, title: `Hosted sim small ${RUN}`, ...hostCashPrize(kobo(500)), questions: questions.slice(0, 3) });
  const smallSet = await api(HOST, "GET", `/parties/${small.id}/questions`);
  const floor = await call(HOST, "DELETE", `/parties/${small.id}/questions/${smallSet.questions[0].id}`);
  ok(floor.status === 409 && floor.body.error === "too_few_questions", "a set of three can't lose one");
  await api(HOST, "POST", `/parties/${small.id}/cancel`, { reason: "sim: only here to test the floor" });

  // ---- 4b. the host's bank and own templates (ADR 0021) -----------------------------------------------
  console.log("\n==== 4b. my questions and my templates ====");
  const bank = await api(HOST, "GET", "/me/question-bank");
  const reused = bank.entries.filter((e: any) => e.uses === 2);
  ok(bank.entries.length === 4 && reused.length === 3, `every published question is in the bank, the three used twice say so (${bank.entries.length}, ${reused.length})`);
  ok((await api(HOST, "GET", `/me/question-bank?q=${encodeURIComponent("Fall")}`)).entries.length === 1, "the bank searches by text");
  ok(!JSON.stringify(await api(PLAYERS[0], "GET", "/me/question-bank")).includes(questions[0].question), "nobody else sees it");
  const myTemplate = await call(HOST, "POST", `/me/templates/from-party/${partyId}`, { name: `Sim set ${RUN}`, occasion: mine.occasion });
  ok(myTemplate.status === 201 && myTemplate.body.questions.length === 4, `the party's set saves as the host's template (${myTemplate.status} ${myTemplate.body.error ?? ""})`);
  const fromMine = await api(HOST, "POST", "/parties", { ...body, template: undefined, title: `Hosted sim from mine ${RUN}`, ...hostCashPrize(kobo(500)), questions: myTemplate.body.questions });
  ok(!!fromMine.id, "a new party publishes straight from my template");
  ok((await api(HOST, "GET", "/me/question-bank")).entries.length === 4, "reusing questions adds uses, not entries");
  await api(HOST, "POST", `/parties/${fromMine.id}/cancel`, { reason: "sim: only here to reuse a template" });
  ok((await call(HOST, "DELETE", `/me/templates/${myTemplate.body.id}`)).status === 204, "and the template deletes");

  const stranger = await call(PLAYERS[0], "GET", `/parties/${partyId}/questions`);
  ok(stranger.status === 403 && stranger.body.error === "host_team_only", "nobody off the host's team reads the set");
  const hostJoin = await call(HOST, "POST", `/parties/${partyId}/join`);
  ok(hostJoin.status === 403 && hostJoin.body.error === "seen_the_questions_cannot_play", "the host can't join their own party");
  for (const h of PLAYERS) ok((await call(h, "POST", `/parties/${partyId}/join`)).status === 201, `${h} joins`);
  const lobby = JSON.stringify(await api(PLAYERS[0], "GET", `/parties/${partyId}`));
  ok(!questions.some((q) => lobby.includes(q.question)) && !lobby.includes("correctIndex"), "a player's party detail shows none of the questions");
  ok((await call(PLAYERS[0], "GET", `/parties/${partyId}/questions`)).status === 403, "nor can a seated player read them");

  // ---- 5. play, with a question voided by flags ----------------------------------------------------
  console.log("\n==== 5. play ====");
  const payloadOf = async (id: string) => (await db.select().from(partyQuestions).where(eq(partyQuestions.id, id)))[0];
  let resolveFinal!: (rows: any[]) => void;
  const finalRows = new Promise<any[]>((r) => (resolveFinal = r));
  const voided: any[] = [];
  const reveals: any[] = [];
  let disclosure: any = null;
  const viewIds: string[] = [];
  const hostRoom = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId, devUser: HOST });
  rooms.push(hostRoom);
  hostRoom.onMessage(MSG.phase, (m: any) => { if (m?.questions) disclosure = m.questions; });
  hostRoom.onMessage(MSG.question, (v: any) => { viewIds[v.idx] = v.questionId; });
  hostRoom.onMessage(MSG.questionVoided, (m: any) => voided.push(m));
  hostRoom.onMessage(MSG.reveal, (r: any) => reveals.push(r));
  hostRoom.onMessage(MSG.finalStandings, (f: any) => resolveFinal(f.rows));
  for (const t of [MSG.standings, MSG.chatMessage, MSG.presence, MSG.error, MSG.seats]) hostRoom.onMessage(t, () => {});
  // ada is right and quick, bayo right and slower, chi wrong; on VOID_IDX everyone flags instead of answering.
  const plan: Record<string, { right: boolean; ms: number }> = { [PLAYERS[0]]: { right: true, ms: 300 }, [PLAYERS[1]]: { right: true, ms: 2_000 }, [PLAYERS[2]]: { right: false, ms: 300 } };
  for (const h of PLAYERS) {
    const room = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId, devUser: h });
    rooms.push(room);
    room.onMessage(MSG.question, async (view: any) => {
      if (view.idx === VOID_IDX) return setTimeout(() => room.send(MSG.flag, { questionId: view.questionId, reason: "wrong_answer" }), 200);
      const q = (await payloadOf(view.questionId)).payload as { correctIndex: number };
      const index = plan[h].right ? q.correctIndex : (q.correctIndex + 1) % 4;
      setTimeout(() => room.send(MSG.answer, { index }), plan[h].ms);
    });
    for (const t of [MSG.phase, MSG.reveal, MSG.standings, MSG.chatMessage, MSG.presence, MSG.error, MSG.seats, MSG.questionVoided, MSG.finalStandings]) room.onMessage(t, () => {});
  }
  await promoteStart(partyId);
  console.log("3 players + the watching host; playing 4 questions (~80s)…");
  const final = await Promise.race([finalRows, sleep(240_000).then(() => { throw new Error("hosted sim timed out after 240s"); })]);
  for (const r of final) console.log(`  #${r.rank} ${handleOf(r.userId).padEnd(14)} score=${r.score}`);
  ok(disclosure?.hostWritten === true && disclosure.count === 4, "the room says host-written, and how many");
  ok(final.length === 3 && !final.some((r: any) => r.userId === ids.get(HOST)), "three players ranked, the host never among them");
  ok(final[0]?.userId === ids.get(PLAYERS[0]) && final[1]?.userId === ids.get(PLAYERS[1]) && final[2]?.score === 0, "quick and right first, slower and right second, wrong last");

  const voidedId = viewIds[VOID_IDX];
  ok(voided.length === 1 && voided[0].questionId === voidedId && voided[0].idx === VOID_IDX && voided[0].total === 4 && !("replacementAdded" in voided[0]),
    `the room is told the question was voided, with no replacement (${JSON.stringify(voided[0])})`);
  ok(reveals.filter((r) => r.idx === VOID_IDX).every((r) => r.voided) && viewIds.filter(Boolean).length === 4, "its reveal says voided, and the party still plays four questions, no more");
  ok((await payloadOf(voidedId)).status === "voided", "the question is marked voided");
  const item = await waitFor(async () => (await db.select().from(moderationItems).where(and(eq(moderationItems.kind, "party_question"), eq(moderationItems.refId, voidedId))))[0]);
  ok(!!item && item.status === "open" && item.userId === ids.get(HOST), "the void puts it in the moderation queue, with the host as its subject");
  const flagged = await api(SIM_ADMIN, "GET", "/admin/questions/flagged?view=voided&limit=50");
  const listed = flagged.questions.find((q: any) => q.id === voidedId);
  ok(listed?.flags?.wrong_answer === 3 && !!listed.voided && listed.moderationItemId === item?.id && listed.party.id === partyId && listed.host.id === ids.get(HOST),
    "the admin's flagged questions show it: three wrong-answer flags, the void, its moderation item and the host");

  // ---- 6. settlement -------------------------------------------------------------------------------
  console.log("\n==== 6. settle ====");
  const settled = await waitFor(async () => (await db.select({ status: parties.status }).from(parties).where(eq(parties.id, partyId)))[0]?.status === "finished", { tries: 60 });
  ok(!!settled, "the party settled");
  // 70/30 of ₦2,000: ₦1,400 and ₦600, no rake on a host's prize; the fee on top.
  ok((await partyNetKobo(ids.get(PLAYERS[0])!, partyId)) === kobo(1_400), "1st got ₦1,400");
  ok((await partyNetKobo(ids.get(PLAYERS[1])!, partyId)) === kobo(600), "2nd got ₦600");
  ok((await partyNetKobo(ids.get(PLAYERS[2])!, partyId)) === 0, "3rd got nothing");
  ok((await partyNetKobo(ids.get(HOST)!, partyId)) === -(PRIZE + fee), "the host paid the prize plus the fee, nothing more");
  const [feeEntry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_fee:${partyId}`));
  const [treasury] = feeEntry ? await db.select().from(users).where(eq(users.id, (await db.select().from(ledgerAccounts).where(eq(ledgerAccounts.id, feeEntry.accountId)))[0].userId)) : [];
  ok(feeEntry?.amountKobo === fee && treasury?.isSystem === true, `the fee went to the treasury (${feeEntry?.amountKobo})`);
  const rake = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_rake:${partyId}`));
  ok(rake.length === 0, "no rake on a host's prize");
  const [pot] = await db.select().from(ledgerAccounts).where(and(eq(ledgerAccounts.kind, "party_pot" as never), eq(ledgerAccounts.scope, partyId)));
  ok(!!pot && Number(pot.balanceKobo) === 0, `nothing is left in the pot (${pot?.balanceKobo})`);
} catch (e) {
  ok(false, `sim:hosted stopped: ${(e as Error).stack ?? e}`);
} finally {
  await Promise.race([Promise.allSettled(rooms.map((r) => r.leave())), sleep(3_000)]);
  await putBack();
  await closeQueues(partyQueue());
  await sql.end();
}

const failures = failureCount();
console.log(failures ? `\n${failures} assertion(s) FAILED` : "\nhosted-sim: all assertions passed");
process.exit(failures ? 1 : 0);
