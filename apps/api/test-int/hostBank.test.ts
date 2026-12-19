/**
 * A host's question bank and own templates (ADR 0021) against the real database: publishing saves every question to
 * the public host's bank (one entry per distinct question, used N×), edits and deletes keep it in step, search and
 * filters, privacy (nobody else, no player view), a brand's bank shared by its team per role, moderation and account
 * deletion removing it; my templates saved from the builder and from a party, edited, deleted, inside the cap.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  actOnItem, archiveAccount, brandMembers, db, getPartyConfig, hostTemplates, moderationItems, partyQuestions, queueQuestionForReview, questionBank, setPartyConfig, sql, type User,
} from "@contestly/db";
import { questionBankResponseSchema, hostTemplateSchema, hostTemplatesResponseSchema } from "@contestly/shared/hostBank";
import { as, asBrand, hostQuestions, makeBrand, makeUser, tag, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let n = 0;
const person = (extra: Parameters<typeof makeUser>[1] = {}) => makeUser(`bank${++n}`, extra);
const free = (questions = hostQuestions(), over: Record<string, unknown> = {}) =>
  ({ title: `Bank ${tag} ${++n}`, lanes: ["General knowledge"], questions, funding: "pooled", entryKobo: 0, maxPlayers: 8, split: "winner", ...over });
const publish = async (headers: Record<string, string>, questions = hostQuestions(), over: Record<string, unknown> = {}) => {
  const res = await app.inject({ method: "POST", url: "/parties", headers, payload: free(questions, over) });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
const bank = async (headers: Record<string, string>, query = "") => {
  const res = await app.inject({ method: "GET", url: `/me/question-bank${query}`, headers });
  expect(res.statusCode, res.body).toBe(200);
  return questionBankResponseSchema.parse(res.json());
};
const occasion = async (u: User) => hostTemplatesResponseSchema.parse((await app.inject({ method: "GET", url: "/me/templates", headers: as(u) })).json()).occasions[0].id;
const templateBody = (occ: string, over: Record<string, unknown> = {}) =>
  ({ name: "Quiz night", occasion: occ, cover: { color: "#FF5A5F", emoji: "🎂" }, secondsPerQuestion: 20, questions: hostQuestions(), ...over });

beforeAll(async () => { ({ app } = await testApp()); });
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("the question bank", () => {
  it("keeps every question a host publishes, once each, used N× with the parties it was in", async () => {
    const host = await person();
    const shared = hostQuestions(1, "Everyone knows")[0];
    const first = await publish(as(host), [shared, ...hostQuestions(2, "First")]);
    const second = await publish(as(host), [shared, ...hostQuestions(2, "Second")]);
    const got = await bank(as(host));
    expect(got.entries).toHaveLength(5);
    const reused = got.entries.find((e) => e.question.question === shared.question)!;
    expect(reused).toMatchObject({ uses: 2, question: { format: "pick_one", options: shared.options, correctIndex: 0 } });
    expect(reused.parties.map((p) => p.id).sort()).toEqual([first, second].sort());
    expect(reused.lastUsedAt).not.toBeNull();
    expect(got.parties.map((p) => p.id).sort()).toEqual([first, second].sort());
  });

  it("follows the set while the party is open: an edit replaces the old wording, a delete removes what no party holds", async () => {
    const host = await person();
    const id = await publish(as(host), hostQuestions(4, "Draft"));
    const [q] = (await app.inject({ method: "GET", url: `/parties/${id}/questions`, headers: as(host) })).json().questions;
    const edited = await app.inject({ method: "PUT", url: `/parties/${id}/questions/${q.id}`, headers: as(host), payload: { ...hostQuestions(1, "Fixed")[0] } });
    expect(edited.statusCode, edited.body).toBeLessThan(300);
    let texts = (await bank(as(host))).entries.map((e) => e.question.question);
    expect(texts).toContain("Fixed 1?");
    expect(texts).not.toContain("Draft 1?");
    const added = await app.inject({ method: "POST", url: `/parties/${id}/questions`, headers: as(host), payload: hostQuestions(1, "Added")[0] });
    expect(added.statusCode).toBe(201);
    expect((await bank(as(host))).entries.map((e) => e.question.question)).toContain("Added 1?");
    const deleted = await app.inject({ method: "DELETE", url: `/parties/${id}/questions/${added.json().id}`, headers: as(host) });
    expect(deleted.statusCode).toBeLessThan(300);
    texts = (await bank(as(host))).entries.map((e) => e.question.question);
    expect(texts).not.toContain("Added 1?");
  });

  it("searches the text, filters by format and by party, and pages", async () => {
    const host = await person();
    const a = await publish(as(host), hostQuestions(3, "Jollof"));
    await publish(as(host), [...hostQuestions(2, "Suya"), { format: "order", question: "Oldest first", items: ["Lagos", "Kano", "Abuja"] }]);
    expect((await bank(as(host), "?q=jollof")).entries).toHaveLength(3);
    expect((await bank(as(host), "?q=Wrong%20A1")).entries.length).toBeGreaterThan(0); // the options too
    expect((await bank(as(host), "?format=order")).entries.map((e) => e.question.question)).toEqual(["Oldest first"]);
    expect((await bank(as(host), `?partyId=${a}`)).entries).toHaveLength(3);
    const page = await bank(as(host), "?limit=4");
    expect(page.entries).toHaveLength(4);
    expect(page.nextOffset).toBe(4);
    const rest = await bank(as(host), "?limit=4&offset=4");
    expect(rest.entries).toHaveLength(2);
    expect(rest.nextOffset).toBeNull();
  });

  it("is private: nobody else reads or deletes it, and no party or player view carries it", async () => {
    const [host, other, player] = [await person(), await person(), await person()];
    const id = await publish(as(host));
    const entry = (await bank(as(host))).entries[0];
    expect((await bank(as(other))).entries).toHaveLength(0);
    expect((await app.inject({ method: "DELETE", url: `/me/question-bank/${entry.id}`, headers: as(other) })).statusCode).toBe(404);
    const detail = (await app.inject({ method: "GET", url: `/parties/${id}`, headers: as(player) })).body;
    expect(detail).not.toContain(entry.id);
    expect(detail).not.toContain("question-bank");
    expect((await app.inject({ method: "DELETE", url: `/me/question-bank/${entry.id}`, headers: as(host) })).statusCode).toBe(204);
    expect((await bank(as(host))).entries.map((e) => e.id)).not.toContain(entry.id);
  });

  it("a brand's bank is the brand's: its owner, admins and hosts share it, viewers and outsiders can't", async () => {
    const [owner, hostMember, viewer, outsider] = [await person(), await person(), await person(), await person()];
    const brand = await makeBrand(owner);
    await db.insert(brandMembers).values([{ brandId: brand.id, userId: hostMember.id, role: "host" }, { brandId: brand.id, userId: viewer.id, role: "viewer" }]);
    await publish(asBrand(hostMember, brand), hostQuestions(3, "Brand"));
    expect((await bank(asBrand(owner, brand))).entries).toHaveLength(3);
    expect((await bank(asBrand(hostMember, brand))).entries).toHaveLength(3);
    expect((await bank(as(hostMember))).entries).toHaveLength(0); // their own bank is separate
    expect((await app.inject({ method: "GET", url: "/me/question-bank", headers: asBrand(viewer, brand) })).json().error).toBe("brand_role_forbidden");
    expect((await app.inject({ method: "GET", url: "/me/question-bank", headers: asBrand(outsider, brand) })).statusCode).toBe(404);
  });

  it("loses a question the moderation queue removes", async () => {
    const [host, admin] = [await person(), await person({ adminRole: "admin" })];
    const id = await publish(as(host), hostQuestions(3, "Rude"));
    const [row] = await db.select().from(partyQuestions).where(eq(partyQuestions.partyId, id)).limit(1);
    await queueQuestionForReview(db, { questionId: row.id, partyId: id, hostUserId: host.id, cause: "inappropriate", snapshot: row.payload });
    const [item] = await db.select({ id: moderationItems.id }).from(moderationItems).where(and(eq(moderationItems.kind, "party_question"), eq(moderationItems.refId, row.id)));
    await actOnItem(admin.id, item.id, { action: "remove", reason: "not for a party" });
    expect((await bank(as(host))).entries).toHaveLength(2);
  });

  it("goes with the account, and so do its templates", async () => {
    const host = await person();
    await publish(as(host));
    await app.inject({ method: "POST", url: "/me/templates", headers: as(host), payload: templateBody(await occasion(host)) });
    await db.transaction((tx) => archiveAccount(tx, host, "test"));
    expect(await db.select().from(questionBank).where(eq(questionBank.ownerId, host.id))).toHaveLength(0);
    expect(await db.select().from(hostTemplates).where(eq(hostTemplates.ownerId, host.id))).toHaveLength(0);
  });
});

describe("my templates", () => {
  it("are saved from the builder, edited, renamed and deleted, privately", async () => {
    const [host, other] = [await person(), await person()];
    const occ = await occasion(host);
    const saved = await app.inject({ method: "POST", url: "/me/templates", headers: as(host), payload: templateBody(occ) });
    expect(saved.statusCode, saved.body).toBe(201);
    const t = hostTemplateSchema.parse(saved.json());
    expect(t.questions[0]).toMatchObject({ format: "pick_one", correctIndex: 0 });
    const renamed = await app.inject({ method: "PATCH", url: `/me/templates/${t.id}`, headers: as(host), payload: { name: "Friday quiz" } });
    expect(renamed.json()).toMatchObject({ name: "Friday quiz", questions: t.questions });
    expect((await app.inject({ method: "PATCH", url: `/me/templates/${t.id}`, headers: as(other), payload: { name: "Mine now" } })).statusCode).toBe(404);
    expect(hostTemplatesResponseSchema.parse((await app.inject({ method: "GET", url: "/me/templates", headers: as(other) })).json()).templates).toHaveLength(0);
    expect((await app.inject({ method: "DELETE", url: `/me/templates/${t.id}`, headers: as(other) })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/me/templates/${t.id}`, headers: as(host) })).statusCode).toBe(204);
  });

  it("are saved from a party the host hosted, its set with the answers; never from someone else's", async () => {
    const [host, other] = [await person(), await person()];
    const occ = await occasion(host);
    const id = await publish(as(host), hostQuestions(4, "Party"), { secondsPerQuestion: 30 });
    const saved = await app.inject({ method: "POST", url: `/me/templates/from-party/${id}`, headers: as(host), payload: { name: "Again", occasion: occ } });
    expect(saved.statusCode, saved.body).toBe(201);
    expect(saved.json()).toMatchObject({ name: "Again", secondsPerQuestion: 30 });
    expect(saved.json().questions.map((q: { question: string }) => q.question)).toEqual(["Party 1?", "Party 2?", "Party 3?", "Party 4?"]);
    expect((await app.inject({ method: "POST", url: `/me/templates/from-party/${id}`, headers: as(other), payload: { name: "Stolen", occasion: occ } })).statusCode).toBe(404);
  });

  it("take only an occasion from Contestly's templates, and refuse unsafe words", async () => {
    const host = await person();
    const occ = await occasion(host);
    expect((await app.inject({ method: "POST", url: "/me/templates", headers: as(host), payload: templateBody("not-an-occasion") })).json().error).toBe("occasion_unknown");
    const rude = [{ ...hostQuestions(1)[0], question: "What the fuck?" }];
    const res = await app.inject({ method: "POST", url: "/me/templates", headers: as(host), payload: templateBody(occ, { questions: rude }) });
    expect(res.json()).toMatchObject({ error: "question_text_unsafe", details: { index: 0 } });
  });

  it("stop at the party config's cap", async () => {
    const host = await person();
    const occ = await occasion(host);
    const was = await getPartyConfig();
    await setPartyConfig({ ...was, hostTemplatesMax: 2 });
    try {
      for (const i of [1, 2]) expect((await app.inject({ method: "POST", url: "/me/templates", headers: as(host), payload: templateBody(occ, { name: `Set ${i}` }) })).statusCode).toBe(201);
      const third = await app.inject({ method: "POST", url: "/me/templates", headers: as(host), payload: templateBody(occ, { name: "Set 3" }) });
      expect(third.statusCode).toBe(409);
      expect(third.json()).toMatchObject({ error: "template_cap_reached", details: { max: 2 } });
      expect(hostTemplatesResponseSchema.parse((await app.inject({ method: "GET", url: "/me/templates", headers: as(host) })).json()).max).toBe(2);
    } finally {
      await setPartyConfig(was);
    }
  });
});
