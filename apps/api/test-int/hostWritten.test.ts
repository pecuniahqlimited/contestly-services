/**
 * Host-written questions (ADR 0020, row 2b) against the real database: publishing a party with its own questions
 * (at least three, the word list naming the question by index, a template's pace and cover laid under the body and a
 * copy kept, an unknown template refused); the host never seated and the host's team barred from playing; the
 * questions API (read marks seen, add, edit, delete to the minimum, reorder, not the host's 403, not open 409);
 * entries refused while switched off; the caps by host type; the platform fee (held with the prize, taken at
 * settlement to the treasury, released on a cancel); the linked-winner hold (held at threshold 0, an unlinked winner
 * paid, a raised threshold paid; one admin clears; reject passes it on; never the winner or the host); coins for
 * hosting (paid once for a party that counts, not at 0, the daily cap); the admin's templates (save and preview,
 * with a reason, logged); and GET /admin/questions/flagged.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import {
  adminActions, adminAlerts, contactMatches, currentPartyTemplates, db, getPartyConfig, heldPrizes, ledger, ledgerAccounts, ledgerEntries, parties, partyAnswers, partyPlayers,
  partyQuestionEvents, partyQuestions, recordPartyProgress, savePartyTemplates, setPartyConfig, sql, takeSeat, type Party, type User,
} from "@contestly/db";
import { hasProfanity, kobo, partyTemplatesResponseSchema, type HostWrittenRules, type PartyConfig, type PartyTemplate, type PartyTemplatesConfig } from "@contestly/shared";
import { grade } from "@contestly/game";
import { settle } from "../../worker/src/partySettle.js";
import { as, asBrand, hostQuestions, makeBrand, makeUser, tag, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let admin: User;
let before: PartyTemplatesConfig;
let version: number;
let n = 0;
const person = (p: string, extra: Partial<User> = {}) => makeUser(`hw${p}${++n}`, extra);

const RULES: HostWrittenRules = {
  capsByHost: {
    person: { maxEntryKobo: kobo(1_000), maxHostPrizeKobo: kobo(50_000), maxPotKobo: kobo(50_000) },
    brand: { maxEntryKobo: kobo(5_000), maxHostPrizeKobo: kobo(200_000), maxPotKobo: kobo(200_000) },
  },
  linkedHoldThresholdKobo: 0, recentBlockDays: 7, newAccountDays: 14, ipWindowHoursBefore: 24, maxAccountsPerIp: 5,
};
const BIRTHDAY: PartyTemplate = {
  id: "test-birthday", name: "Birthday", pitch: "How well do you know the birthday star?", occasion: "birthday", lanes: [], hidden: false, sample: true,
  cover: { color: "#FF5A5F", emoji: "🎂" }, secondsPerQuestion: 25,
  questions: [{ question: "Where was the birthday star born?", options: [] }, { question: "Their favourite food?", options: ["Jollof", "Amala", "Suya", "Egusi"] }, { question: "Their first job?", options: [] }],
};
const HIDDEN: PartyTemplate = { ...BIRTHDAY, id: "test-hidden", name: "Resting", hidden: true };

const fund = (u: { id: string }, amountKobo: number) => db.transaction((tx) => ledger.post(tx, { userId: u.id, kind: "cash", amountKobo, type: "topup", idempotencyKey: `t:hw:${tag}:${randomUUID()}` }));
const cash = async (u: { id: string }) => (await ledger.balances(u.id)).cashKobo;
const bonus = async (u: { id: string }) => (await ledger.balances(u.id)).bonusKobo;
const hold = async (u: User) => (await db.select().from(ledgerAccounts).where(and(eq(ledgerAccounts.kind, "prize_hold"), eq(ledgerAccounts.scope, u.id))))[0]?.balanceKobo ?? 0;
const partyRow = async (id: string) => (await db.select().from(parties).where(eq(parties.id, id)))[0];
const create = (u: User, body: Record<string, unknown>, headers: Record<string, string> = as(u)) => app.inject({ method: "POST", url: "/parties", headers, payload: body });
const free = (over: Record<string, unknown> = {}) => ({ title: `Ada's 25th ${tag}`, lanes: ["General knowledge"], questions: hostQuestions(), funding: "pooled", entryKobo: 0, maxPlayers: 8, split: "winner", ...over });
const prized = (prizeKobo: number, over: Record<string, unknown> = {}) => free({ funding: "host", hostPoolKobo: prizeKobo, maxPlayers: 4, ...over });
const heldIn = (partyId: string) => db.select().from(heldPrizes).where(eq(heldPrizes.partyId, partyId));
const decide = (kind: "clear" | "reject", id: string, u: User, reason?: string) =>
  app.inject({ method: "POST", url: `/admin/party-templates/held-prizes/${id}/${kind}`, headers: as(u), payload: reason ? { reason } : {} });

/** The party config changed for one test, then put back as it was. */
async function withPartyConfig(change: (c: PartyConfig) => PartyConfig, run: () => Promise<void>) {
  const was = await getPartyConfig();
  await setPartyConfig(change(was));
  try { await run(); } finally { await setPartyConfig(was); }
}
/** The template config (templates and rules) changed for one test, then put back (a new version, as every save is). */
async function withTemplates(change: (c: PartyTemplatesConfig) => PartyTemplatesConfig, run: () => Promise<void>) {
  const was = (await currentPartyTemplates()).config;
  await db.transaction((tx) => savePartyTemplates(tx, change(was), admin.id));
  try { await run(); } finally { await db.transaction((tx) => savePartyTemplates(tx, was, admin.id)); }
}

const settleDeps = { emit: async () => undefined, publishLine: async () => undefined, queueRecordProgress: async () => undefined };
/**
 * An open party played out as the room leaves it: each user seated straight in the database (no request of theirs,
 * so no IP signal links them to the host), every question played and answered, ranked in the order given, settled
 * by the worker's own settle.
 */
async function playOut(partyId: string, order: User[]): Promise<Party> {
  const p = await partyRow(partyId);
  for (const u of order) await db.transaction((tx) => takeSeat(tx, p, u.id, 0));
  await db.update(parties).set({ status: "live", liveAt: new Date() }).where(eq(parties.id, partyId));
  for (const [i, u] of order.entries()) await db.update(partyPlayers).set({ rank: i + 1, score: 1000 - i }).where(and(eq(partyPlayers.partyId, partyId), eq(partyPlayers.userId, u.id)));
  const qs = await db.update(partyQuestions).set({ status: "played" }).where(eq(partyQuestions.partyId, partyId)).returning();
  for (const q of qs) await db.insert(partyAnswers).values(order.map((u) => ({ partyId, questionId: q.id, userId: u.id, answer: { index: 0 }, answeredMs: 1000, correctness: 100, points: 100 })));
  await settle(settleDeps, partyId);
  return partyRow(partyId);
}

beforeAll(async () => {
  ({ app } = await testApp());
  admin = await makeUser("hwadmin", { adminRole: "admin" });
  const current = await currentPartyTemplates();
  before = current.config;
  version = (await db.transaction((tx) => savePartyTemplates(tx, { templates: [BIRTHDAY, HIDDEN], rules: RULES }, admin.id))).version;
});
afterAll(async () => {
  await db.transaction((tx) => savePartyTemplates(tx, before, admin.id));
  await app.close();
  await sql.end();
});

describe("publishing a party with its own questions", () => {
  it("at least three; the word list names the question by index; the host isn't seated and can't join", async () => {
    const host = await person("host");
    expect((await create(host, free({ questions: hostQuestions(2) }))).statusCode).toBe(400);
    expect(hasProfanity("shit")).toBe(true);
    const dirty = hostQuestions(3);
    dirty[1] = { ...dirty[1], options: ["Right", "shit", "Wrong", "Other"] };
    const refused = await create(host, free({ questions: dirty }));
    expect([refused.statusCode, refused.json().error, refused.json().details]).toEqual([422, "question_text_unsafe", { index: 1 }]);
    const unfilled = hostQuestions(3);
    unfilled[2] = { ...unfilled[2], question: "What is [name]'s go-to order?" };
    const left = await create(host, free({ questions: unfilled }));
    expect([left.statusCode, left.json().error, left.json().details]).toEqual([422, "placeholder_left", { index: 2, placeholder: "[name]" }]);

    const res = await create(host, free({ questions: hostQuestions(4) }));
    expect(res.statusCode, res.body).toBe(201);
    const p = await partyRow(res.json().id);
    expect(p).toMatchObject({ questionCount: 4, questionSeconds: 15, template: null });
    const rows = await db.select().from(partyQuestions).where(eq(partyQuestions.partyId, p.id)).orderBy(asc(partyQuestions.idx));
    expect(rows.map((r) => [r.idx, r.status, r.format])).toEqual([0, 1, 2, 3].map((i) => [i, "pending", "pick_one"]));
    expect(rows[0].payload).toEqual({ question: "Question 1?", options: ["Right 1", "Wrong A1", "Wrong B1", "Wrong C1"], correctIndex: 0 });
    expect(await db.select().from(partyPlayers).where(eq(partyPlayers.partyId, p.id))).toEqual([]);
    const join = await app.inject({ method: "POST", url: `/parties/${p.id}/join`, headers: as(host) });
    expect([join.statusCode, join.json().error]).toEqual([403, "seen_the_questions_cannot_play"]);
    // Players never get the right answers from the party.
    expect(JSON.stringify((await app.inject({ url: `/parties/${p.id}` })).json())).not.toContain("correctIndex");
  });

  it("a template lays its pace and cover under the body and the party keeps a copy; an unknown or hidden one is refused", async () => {
    const host = await person("tpl");
    expect(partyTemplatesResponseSchema.parse((await app.inject({ url: "/party-templates", headers: as(host) })).json()).templates.map((t) => t.id)).toEqual(["test-birthday"]);
    const made = await create(host, free({ template: { id: BIRTHDAY.id, version }, secondsPerQuestion: undefined, coverColor: undefined, coverEmoji: undefined }));
    expect(made.statusCode, made.body).toBe(201);
    const p = await partyRow(made.json().id);
    expect(p).toMatchObject({ questionSeconds: 25, coverEmoji: "🎂", coverColor: "#FF5A5F", template: { id: BIRTHDAY.id, version, name: "Birthday", occasion: "birthday" } });
    // What the host sends wins.
    const mine = await create(host, free({ template: { id: BIRTHDAY.id, version }, secondsPerQuestion: 10, coverEmoji: "🥳" }));
    expect(await partyRow(mine.json().id)).toMatchObject({ questionSeconds: 10, coverEmoji: "🥳" });
    expect((await create(host, free({ template: { id: "nope", version } }))).json().error).toBe("template_not_found");
    // A hidden template isn't offered, so it can't make a party either.
    expect((await create(host, free({ template: { id: HIDDEN.id, version } }))).json().error).toBe("template_not_found");
    // A later version renaming it never touches the party's copy.
    await withTemplates((c) => ({ ...c, templates: c.templates.map((t) => (t.id === BIRTHDAY.id ? { ...t, name: "Birthday bash" } : t)) }), async () => {
      expect((await partyRow(p.id)).template).toMatchObject({ name: "Birthday" });
    });
  });
});

describe("the questions API, for the host's team while the party is open", () => {
  it("every host-written format: published, stored as the game grades it, read back as written, edited; never a picture", async () => {
    const host = await person("fmthost");
    const questions = [
      { format: "pick_one", question: "Capital of Nigeria?", options: ["Lagos", "Abuja", "Kano", "Jos"], correctIndex: 1 },
      { format: "pick_all", question: "Which are in Lagos?", options: ["Ikeja", "Kano", "Lekki", "Jos"], correctIndexes: [0, 2] },
      { format: "order", question: "Oldest bridge first", items: ["Carter", "Eko", "Third Mainland"] },
      { format: "match", question: "Bridge to its year", pairs: [{ left: "Carter", right: "1901" }, { left: "Eko", right: "1975" }, { left: "Third Mainland", right: "1990" }] },
    ];
    const res = await create(host, free({ questions }));
    expect(res.statusCode, res.body).toBe(201);
    const id: string = res.json().id;
    const rows = await db.select().from(partyQuestions).where(eq(partyQuestions.partyId, id)).orderBy(asc(partyQuestions.idx));
    expect(rows.map((r) => r.format)).toEqual(["pick_one", "pick_all", "order", "match"]);
    // The right order played in, graded right; the order shown, graded wrong.
    const order = rows[2].payload as { items: string[]; correctOrder: number[] };
    expect(order.items).not.toEqual(questions[2].items);
    expect(grade("order", order, { order: order.correctOrder })).toBe(1);
    expect(grade("order", order, { order: order.items.map((_, i) => i) })).toBeLessThan(1);
    const url = `/parties/${id}/questions`;
    const read = async () => (await app.inject({ url, headers: as(host) })).json().questions as Record<string, unknown>[];
    expect((await read()).map(({ id: _i, idx: _x, status: _s, ...q }) => q)).toEqual(questions);
    const matchId = rows[3].id;
    const edited = { ...questions[3], pairs: [...(questions[3].pairs as object[]), { left: "Lekki-Ikoyi", right: "2013" }] };
    expect((await app.inject({ method: "PUT", url: `${url}/${matchId}`, headers: as(host), payload: edited })).statusCode).toBe(204);
    expect((await read())[3]).toMatchObject({ format: "match", pairs: edited.pairs });
    const unsafe = await app.inject({ method: "POST", url, headers: as(host), payload: { format: "order", question: "Sort them", items: ["one", "shit", "three"] } });
    expect([unsafe.statusCode, unsafe.json().error]).toEqual([422, "question_text_unsafe"]);
    const picture = await app.inject({ method: "POST", url, headers: as(host), payload: { format: "picture", question: "Who?", options: ["a", "b", "c", "d"], correctIndex: 0 } });
    expect(picture.statusCode).toBe(400);
  });

  it("read (marks seen), add, edit, delete down to the minimum, reorder; nobody else; nothing once it's live", async () => {
    const host = await person("qhost");
    const stranger = await person("qother");
    const id: string = (await create(host, free())).json().id;
    const url = `/parties/${id}/questions`;
    const read = async () => (await app.inject({ url, headers: as(host) })).json().questions as { id: string; idx: number; question: string; correctIndex: number }[];

    expect((await app.inject({ url, headers: as(stranger) })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url, headers: as(stranger), payload: hostQuestions(1)[0] })).statusCode).toBe(403);
    const first = await read();
    expect(first.map((q) => [q.idx, q.question, q.correctIndex])).toEqual([[0, "Question 1?", 0], [1, "Question 2?", 0], [2, "Question 3?", 0]]);

    const added = await app.inject({ method: "POST", url, headers: as(host), payload: { ...hostQuestions(1, "Added")[0], correctIndex: 2, explanation: "Because" } });
    expect([added.statusCode, added.json().idx]).toEqual([201, 3]);
    expect((await partyRow(id)).questionCount).toBe(4);
    const unsafe = await app.inject({ method: "POST", url, headers: as(host), payload: { question: "Who said shit first?", options: ["A", "B", "C", "D"], correctIndex: 0 } });
    expect([unsafe.statusCode, unsafe.json().error]).toEqual([422, "question_text_unsafe"]);

    const edited = await app.inject({ method: "PUT", url: `${url}/${first[0].id}`, headers: as(host), payload: { question: "Where did we meet?", options: ["Church", "Office", "Gym", "Wedding"], correctIndex: 3 } });
    expect(edited.statusCode).toBe(204);
    const unfilled = await app.inject({ method: "PUT", url: `${url}/${first[1].id}`, headers: as(host), payload: { question: "Where did [bride] grow up?", options: ["Lagos", "Abuja", "Enugu", "Kano"], correctIndex: 0 } });
    expect([unfilled.statusCode, unfilled.json().error, unfilled.json().details]).toEqual([422, "placeholder_left", { index: 1, placeholder: "[bride]" }]);
    const addedUnfilled = await app.inject({ method: "POST", url, headers: as(host), payload: { question: "Who is older?", options: ["[groom]", "B", "C", "D"], correctIndex: 0 } });
    expect([addedUnfilled.statusCode, addedUnfilled.json().error]).toEqual([422, "placeholder_left"]);
    expect((await read())[0]).toMatchObject({ question: "Where did we meet?", correctIndex: 3 });
    const [log] = await db.select().from(partyQuestionEvents).where(and(eq(partyQuestionEvents.questionId, first[0].id), eq(partyQuestionEvents.kind, "edit")));
    expect(log.detail).toMatchObject({ before: { payload: { question: "Question 1?" } } });

    const order = (await read()).map((q) => q.id).reverse();
    expect((await app.inject({ method: "PUT", url: `${url}/order`, headers: as(host), payload: { ids: order } })).statusCode).toBe(204);
    expect((await read()).map((q) => q.id)).toEqual(order);
    expect((await app.inject({ method: "PUT", url: `${url}/order`, headers: as(host), payload: { ids: [order[0], order[0], order[1]] } })).json().error).toBe("order_must_list_every_question");

    expect((await app.inject({ method: "DELETE", url: `${url}/${order[0]}`, headers: as(host) })).statusCode).toBe(204);
    expect((await read()).map((q) => q.idx)).toEqual([0, 1, 2]);
    const tooFew = await app.inject({ method: "DELETE", url: `${url}/${order[1]}`, headers: as(host) });
    expect([tooFew.statusCode, tooFew.json().error]).toEqual([409, "too_few_questions"]);
    expect((await partyRow(id)).questionCount).toBe(3);

    await db.update(parties).set({ status: "live", liveAt: new Date() }).where(eq(parties.id, id));
    const late = await app.inject({ method: "POST", url, headers: as(host), payload: hostQuestions(1)[0] });
    expect([late.statusCode, late.json().error]).toEqual([409, "party_not_open"]);
  });

  it("the host's team: a reader is barred from playing; a seated player who joins the team never sees the set", async () => {
    const owner = await person("bown");
    const brand = await makeBrand(owner);
    const [reader, player] = [await person("brdr"), await person("bply")];
    const id: string = (await create(owner, free(), asBrand(owner, brand))).json().id;
    expect((await app.inject({ method: "POST", url: `/parties/${id}/join`, headers: as(player) })).statusCode).toBe(201);
    for (const u of [reader, player]) {
      const inv = await app.inject({ method: "POST", url: `/brands/${brand.id}/invites`, headers: as(owner), payload: { handle: u.handle, role: "admin" } });
      expect((await app.inject({ method: "POST", url: `/brand-invites/${inv.json().inviteId}/accept`, headers: as(u) })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: `/parties/${id}/questions`, headers: as(reader) })).statusCode).toBe(200);
    const join = await app.inject({ method: "POST", url: `/parties/${id}/join`, headers: as(reader) });
    expect([join.statusCode, join.json().error]).toEqual([403, "seen_the_questions_cannot_play"]);
    const seated = await app.inject({ url: `/parties/${id}/questions`, headers: as(player) });
    expect([seated.statusCode, seated.json().error]).toEqual([409, "you_are_playing_this_party"]);
  });
});

describe("stakes", () => {
  it("entries are refused while switched off; switched on, they take the person's entry cap", async () => {
    const host = await person("entry");
    const refused = await create(host, free({ entryKobo: kobo(500) }));
    expect([refused.statusCode, refused.json().error]).toEqual([422, "entries_disabled"]);
    await withPartyConfig((c) => ({ ...c, limits: { ...c.limits, entriesEnabled: true } }), async () => {
      expect((await create(host, free({ entryKobo: kobo(500) }))).statusCode).toBe(201);
      expect((await create(host, free({ entryKobo: kobo(2_000) }))).json().error).toBe("curate_entry_above_cap");
    });
  });

  it("caps by host type: a person's prize cap, a verified brand's higher one; GET /parties/limits says which", async () => {
    const host = await person("cap");
    await fund(host, kobo(100_000));
    expect((await app.inject({ url: "/parties/limits", headers: as(host) })).json().hostPrizeCapKobo).toBe(kobo(50_000));
    expect((await create(host, prized(kobo(60_000)))).json().error).toBe("curate_prize_above_cap");
    expect((await create(host, prized(kobo(50_000)))).statusCode).toBe(201);
    const owner = await person("capown");
    const brand = await makeBrand(owner, { verified: true });
    await fund(brand, kobo(150_000));
    expect((await app.inject({ url: "/parties/limits", headers: asBrand(owner, brand) })).json().hostPrizeCapKobo).toBe(kobo(200_000));
    const made = await create(owner, prized(kobo(100_000)), asBrand(owner, brand));
    expect(made.statusCode, made.body).toBe(201);
  });
});

describe("the platform fee on a host's cash prize", () => {
  it("held with the prize at creation, taken to the treasury at settlement, released on a cancel", async () => {
    await withPartyConfig((c) => ({ ...c, limits: { ...c.limits, feeBps: 1_000, feeMinKobo: kobo(200), feeMaxKobo: kobo(5_000) } }), async () => {
      const host = await person("fee");
      const prize = kobo(1_000);
      const fee = kobo(200); // 10% is ₦100, under the ₦200 minimum
      expect((await app.inject({ url: "/parties/limits", headers: as(host) })).json().limits).toMatchObject({ feeBps: 1_000, feeMinKobo: fee, feeMaxKobo: kobo(5_000) });
      await fund(host, prize);
      expect((await create(host, prized(prize))).statusCode).toBe(402); // the prize alone isn't enough
      await fund(host, fee);
      const made = await create(host, prized(prize));
      expect(made.statusCode, made.body).toBe(201);
      expect((await partyRow(made.json().id)).feeKobo).toBe(fee);
      expect(await cash(host)).toBe(0);
      const [funded] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_fund:${made.json().id}`));
      expect(Math.abs(funded.amountKobo)).toBe(prize + fee);

      const treasury = await db.transaction((tx) => ledger.treasuryUserId(tx));
      const treasuryBefore = await cash({ id: treasury });
      const [w, x] = [await person("feew"), await person("feex")];
      const p = await playOut(made.json().id, [w, x]);
      expect(p.status).toBe("finished");
      expect([await cash(w), await cash(x)]).toEqual([prize, 0]);
      const [taken] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `party_fee:${p.id}`));
      expect(taken).toMatchObject({ type: "party_fee", amountKobo: fee });
      expect(await cash({ id: treasury })).toBe(treasuryBefore + fee);
      const [pot] = await db.select().from(ledgerAccounts).where(and(eq(ledgerAccounts.kind, "party_pot"), eq(ledgerAccounts.scope, p.id)));
      expect(pot.balanceKobo).toBe(0);

      // A cancel gives back the prize and the fee.
      await fund(host, prize + fee);
      const again = (await create(host, prized(prize))).json().id;
      expect(await cash(host)).toBe(0);
      expect((await app.inject({ method: "POST", url: `/parties/${again}/cancel`, headers: as(host), payload: {} })).statusCode).toBe(200);
      expect(await cash(host)).toBe(prize + fee);
    });
  });
});

describe("the linked-winner hold", () => {
  const PRIZE = kobo(1_000);
  /** A host-funded party the host made (through the API), played out with these in this order. */
  async function prizeParty(host: User, order: User[]) {
    await fund(host, PRIZE);
    const made = await create(host, prized(PRIZE));
    expect(made.statusCode, made.body).toBe(201);
    return playOut(made.json().id, order);
  }

  it("at threshold 0 a linked winner's prize is held (with an alert); an unlinked winner is paid", async () => {
    const host = await person("lhost");
    const [w, x] = [await person("lwin"), await person("lx")];
    await db.insert(contactMatches).values({ userId: host.id, contactUserId: w.id });
    const p = await prizeParty(host, [w, x]);
    const [held] = await heldIn(p.id);
    expect(held).toMatchObject({ userId: w.id, hostUserId: host.id, place: 1, status: "held", amountKobo: PRIZE, evidence: { links: ["contact"], thresholdKobo: 0 } });
    expect([await cash(w), await hold(w)]).toEqual([0, PRIZE]);
    const [alert] = await db.select().from(adminAlerts).where(eq(adminAlerts.dedupeKey, `prize_held:${held.id}`));
    expect(alert).toMatchObject({ kind: "prizes.linked_winner_held", severity: "warning", refId: p.id });
    const listed = (await app.inject({ url: "/admin/party-templates/held-prizes?status=held", headers: as(admin) })).json().prizes;
    expect(listed.find((h: { id: string }) => h.id === held.id)).toMatchObject({ winner: { id: w.id }, host: { id: host.id }, evidence: { links: ["contact"] } });

    const stranger = await person("lstr");
    const q = await prizeParty(await person("lhost2"), [stranger, await person("ly")]);
    expect(await heldIn(q.id)).toEqual([]);
    expect(await cash(stranger)).toBe(PRIZE);
  });

  it("a prize at or below a raised threshold is paid, linked or not", async () => {
    await withTemplates((c) => ({ ...c, rules: { ...c.rules, linkedHoldThresholdKobo: PRIZE } }), async () => {
      const host = await person("thost");
      const w = await person("twin");
      await db.insert(contactMatches).values({ userId: w.id, contactUserId: host.id }); // either way round
      const p = await prizeParty(host, [w, await person("tx")]);
      expect(await heldIn(p.id)).toEqual([]);
      expect(await cash(w)).toBe(PRIZE);
    });
  });

  it("one admin clears it, with a reason, logged; a replay says so; never the host or the winner", async () => {
    const host = await person("chost", { adminRole: "admin" });
    const w = await person("cwin", { adminRole: "admin" });
    await db.insert(contactMatches).values({ userId: host.id, contactUserId: w.id });
    const p = await prizeParty(host, [w, await person("cx")]);
    const [held] = await heldIn(p.id);
    expect((await decide("clear", held.id, admin)).statusCode).toBe(400); // a reason
    expect((await decide("clear", held.id, await person("cnot"), "mine")).statusCode).toBe(403);
    for (const u of [host, w]) expect((await decide("clear", held.id, u, "Looks fine to me")).json().error).toBe("own_transaction");
    const res = await decide("clear", held.id, admin, "Checked: they're just good");
    expect(res.json()).toMatchObject({ replayed: false, prize: { status: "cleared", reason: "Checked: they're just good", decidedBy: { id: admin.id } } });
    expect([await cash(w), await hold(w)]).toEqual([PRIZE, 0]);
    expect((await decide("clear", held.id, admin, "again")).json()).toMatchObject({ replayed: true, prize: { status: "cleared" } });
    expect([await cash(w), await hold(w)]).toEqual([PRIZE, 0]);
    expect((await decide("reject", held.id, admin, "changed my mind")).json().error).toBe("prize_already_decided");
    const logs = await db.select().from(adminActions).where(and(eq(adminActions.targetType, "held_prize"), eq(adminActions.targetId, held.id)));
    expect(logs.map((l) => [l.action, l.adminUserId, l.reason])).toEqual([["prizes.held_clear", admin.id, "Checked: they're just good"]]);
  });

  it("reject passes it to the next placed player (unlinked, so paid in cash), once", async () => {
    const host = await person("rhost");
    const [w, second] = [await person("rwin"), await person("rsec")];
    await db.insert(contactMatches).values({ userId: host.id, contactUserId: w.id });
    const p = await prizeParty(host, [w, second, await person("rthird")]);
    const [held] = await heldIn(p.id);
    const res = await decide("reject", held.id, admin, "Fed the answers by the host");
    expect(res.json()).toMatchObject({ replayed: false, prize: { status: "rejected", outcome: { kind: "passed_on", to: [{ userId: second.id, amountKobo: PRIZE }] } } });
    expect([await cash(w), await hold(w), await cash(second)]).toEqual([0, 0, PRIZE]);
    expect((await decide("reject", held.id, admin, "again")).json()).toMatchObject({ replayed: true });
    expect(await cash(second)).toBe(PRIZE);
    expect((await decide("clear", held.id, admin, "oops")).json().error).toBe("prize_already_decided");
    const [log] = await db.select().from(adminActions).where(and(eq(adminActions.targetId, held.id), eq(adminActions.action, "prizes.held_reject")));
    expect(log.reason).toBe("Fed the answers by the host");
  });
});

describe("coins for hosting", () => {
  const COINS = kobo(50);
  /** A free party the host made, played out by these (four real players make it count, by the default corner config). */
  async function hostedParty(host: User, players: User[]) {
    const p = await playOut((await create(host, free())).json().id, players);
    expect(await recordPartyProgress(p.id)).toBe(true);
    return p;
  }

  it("none while the amount is 0 (the starting value)", async () => {
    expect((await getPartyConfig()).hostingCoinsKobo).toBe(0);
    const host = await person("chost0");
    await hostedParty(host, await Promise.all([1, 2, 3, 4].map((i) => person(`c0p${i}`))));
    expect(await bonus(host)).toBe(0);
  });

  it("paid once for a party that counts, never for one that doesn't, at most the daily cap", async () => {
    await withPartyConfig((c) => ({ ...c, hostingCoinsKobo: COINS, hostingCoinsPerDay: 2 }), async () => {
      const host = await person("coins");
      const players = await Promise.all([1, 2, 3, 4].map((i) => person(`cp${i}`)));
      await hostedParty(host, players.slice(0, 3)); // three real players: doesn't count
      expect(await bonus(host)).toBe(0);
      const p = await hostedParty(host, players);
      expect(await bonus(host)).toBe(COINS);
      const [entry] = await db.select().from(ledgerEntries).where(eq(ledgerEntries.idempotencyKey, `hosting_coins:${p.id}`));
      expect(entry).toMatchObject({ type: "hosting_coins", amountKobo: COINS });
      expect(await recordPartyProgress(p.id)).toBe(false); // a replay pays nothing
      expect(await bonus(host)).toBe(COINS);
      await hostedParty(host, players);
      await hostedParty(host, players); // the third today: over the cap of 2
      expect(await bonus(host)).toBe(2 * COINS);
      expect(await cash(host)).toBe(0); // coins are bonus, never cash
    });
  });
});

describe("admin: templates and flagged questions", () => {
  it("templates: a save needs an admin and a reason and is logged; GET /party-templates leaves hidden ones out; the preview warns", async () => {
    const host = await person("adm");
    const current = await currentPartyTemplates();
    const config = { ...current.config, templates: [{ ...BIRTHDAY, hidden: true }, { ...HIDDEN, hidden: false }] };
    expect((await app.inject({ method: "PUT", url: "/admin/party-templates", headers: as(host), payload: { config, reason: "test" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "PUT", url: "/admin/party-templates", headers: as(admin), payload: { config } })).statusCode).toBe(400);
    const saved = await app.inject({ method: "PUT", url: "/admin/party-templates", headers: as(admin), payload: { config, reason: "Birthday rests for a week" } });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().version).toBe(current.version + 1);
    try {
      expect((await app.inject({ url: "/party-templates", headers: as(host) })).json().templates.map((t: { id: string }) => t.id)).toEqual([HIDDEN.id]);
      const [log] = await db.select().from(adminActions).where(and(eq(adminActions.action, "config.party_templates"), eq(adminActions.reason, "Birthday rests for a week")));
      expect(log).toMatchObject({ adminUserId: admin.id, before: { version: current.version }, after: { version: current.version + 1 } });

      const preview = await app.inject({ method: "POST", url: "/admin/party-templates/preview", headers: as(admin), payload: { templateId: BIRTHDAY.id } });
      expect(preview.json()).toMatchObject({ prefill: { secondsPerQuestion: 25, coverEmoji: "🎂", coverColor: "#FF5A5F" }, problems: [] });
      const draft = { ...config, templates: [{ ...BIRTHDAY, questions: [{ question: "Only one, shit?", options: [] }] }] };
      expect((await app.inject({ method: "POST", url: "/admin/party-templates/preview", headers: as(admin), payload: { templateId: BIRTHDAY.id, config: draft } })).json().problems).toHaveLength(2);
      expect((await app.inject({ method: "POST", url: "/admin/party-templates/preview", headers: as(admin), payload: { templateId: "nope" } })).statusCode).toBe(404);
    } finally {
      await db.transaction((tx) => savePartyTemplates(tx, current.config, admin.id));
    }
  });

  it("GET /admin/questions/flagged lists a flagged question with its party, host and flags", async () => {
    const host = await person("fhost");
    const flagger = await person("fflag");
    const id: string = (await create(host, free())).json().id;
    const [q] = await db.select().from(partyQuestions).where(and(eq(partyQuestions.partyId, id), eq(partyQuestions.idx, 1)));
    await db.insert(partyQuestionEvents).values({ partyId: id, questionId: q.id, kind: "flag", userId: flagger.id, reason: "wrong_answer" });
    expect((await app.inject({ url: "/admin/questions/flagged", headers: as(host) })).statusCode).toBe(403);
    const list = (await app.inject({ url: "/admin/questions/flagged", headers: as(admin) })).json().questions;
    expect(list.find((x: { id: string }) => x.id === q.id)).toMatchObject({
      party: { id }, host: { id: host.id }, idx: 1, question: "Question 2?", correctIndex: 0, flags: { wrong_answer: 1 }, voided: null,
    });
  });
});
