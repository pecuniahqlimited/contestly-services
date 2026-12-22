/**
 * Your people through DMs (22 Dec 2026): an accepted request (either side, by answering or replying) or a DM both
 * have written in ties two people, with no time limit; a pending or declined request doesn't, and a block removes it
 * at once. Everything that reads your people sees it: GET /me/people (with "you message each other"), the friends
 * board, people search, crew invites from "my people" only, and the DM rule. Then challenges from anywhere: the
 * for=challenge search marks and GET /me/climb/runs/challengeable.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { blocks, chatMembers, chatThreads, climbRuns, db, partyDays, dmPermissionBetween, openDm, playedWith, postMessage, sql, threadById, users, yourPeople, type User } from "@contestly/db";
import { DEFAULT_CHAT_CONFIG, challengeableRunsResponseSchema, dmKey, lagosDay, weekOf, peopleSearchResponseSchema, yourPeopleResponseSchema } from "@contestly/shared";
import { as, makeBrand, makeUser, tag, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let seq = 0;
const person = (name: string, extra: Partial<User> = {}) => makeUser(`dm${name}${++seq}`, extra);
const deps = { cfg: DEFAULT_CHAT_CONFIG, voiceUploaded: async () => true };
const say = async (sender: User, threadId: string, text = "hi") => postMessage({ thread: (await threadById(threadId))!, sender, clientMsgId: randomUUID(), text }, deps);
const answerRequest = (u: User, threadId: string, what: "accept" | "decline") => app.inject({ method: "POST", url: `/chats/${threadId}/request/${what}`, headers: as(u) });
const peopleOf = async (u: User) => yourPeopleResponseSchema.parse((await app.inject({ url: "/me/people", headers: as(u) })).json()).people;
const tied = async (a: User, b: User) => (await yourPeople(a.id)).has(b.id) && (await yourPeople(b.id)).has(a.id);
/** A request from `from` to `to` (strangers): the thread, with one line in it. */
async function request(from: User, to: User) {
  const { threadId, permission } = await openDm(from, to);
  expect(permission).toBe("request");
  await say(from, threadId);
  return threadId;
}

beforeAll(async () => { ({ app } = await testApp()); });
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("the DM tie", () => {
  it("an accepted request ties both, without a reply; /me/people says you message each other", async () => {
    const [ada, kemi] = [await person("ada"), await person("kemi")];
    const threadId = await request(ada, kemi);
    expect(await tied(ada, kemi)).toBe(false); // pending
    expect((await answerRequest(kemi, threadId, "accept")).statusCode).toBe(200);
    expect(await tied(ada, kemi)).toBe(true);
    for (const [u, them] of [[ada, kemi], [kemi, ada]] as const) {
      expect(await peopleOf(u)).toEqual([expect.objectContaining({ id: them.id, relationship: "you_message_each_other" })]);
    }
  });

  it("replying to a request accepts it, and ties them", async () => {
    const [ada, kemi] = [await person("ada"), await person("kemi")];
    const threadId = await request(ada, kemi);
    await say(kemi, threadId, "hey back");
    expect(await tied(ada, kemi)).toBe(true);
  });

  it("a declined or still-pending request is no tie", async () => {
    const [ada, kemi, zee] = [await person("ada"), await person("kemi"), await person("zee")];
    const declined = await request(ada, kemi);
    expect((await answerRequest(kemi, declined, "decline")).statusCode).toBe(200);
    await request(ada, zee);
    expect(await tied(ada, kemi)).toBe(false);
    expect(await tied(ada, zee)).toBe(false);
    expect(await peopleOf(ada)).toEqual([]);
  });

  it("a DM that was never a request ties them once both have written, not before", async () => {
    const [ada, kemi] = [await person("ada"), await person("kemi")];
    // They finished a party together long ago: direct DMs, but no longer each other's people by that.
    const [a, b] = [ada.id, kemi.id].sort();
    await db.insert(playedWith).values({ userA: a, userB: b, lastPlayedAt: new Date(Date.now() - 90 * 86_400_000) });
    expect(await tied(ada, kemi)).toBe(false);
    const { threadId, permission } = await openDm(ada, kemi);
    expect(permission).toBe("direct");
    await say(ada, threadId);
    expect(await tied(ada, kemi)).toBe(false); // only one has written
    await say(kemi, threadId);
    expect(await tied(ada, kemi)).toBe(true);
    // played_with_you is the weaker tie: the row says they message each other.
    expect((await peopleOf(ada))[0]).toMatchObject({ id: kemi.id, relationship: "you_message_each_other" });
  });

  it("has no time limit", async () => {
    const [ada, kemi] = [await person("ada"), await person("kemi")];
    const threadId = await request(ada, kemi);
    await answerRequest(kemi, threadId, "accept");
    const longAgo = new Date(Date.now() - 400 * 86_400_000);
    await db.update(chatMembers).set({ acceptedAt: longAgo, wroteAt: longAgo, joinedAt: longAgo }).where(eq(chatMembers.threadId, threadId));
    expect(await tied(ada, kemi)).toBe(true);
  });

  it("a block either way removes it at once", async () => {
    const [ada, kemi] = [await person("ada"), await person("kemi")];
    const threadId = await request(ada, kemi);
    await answerRequest(kemi, threadId, "accept");
    expect(await tied(ada, kemi)).toBe(true);
    await db.insert(blocks).values({ blockerId: kemi.id, blockedId: ada.id });
    expect(await tied(ada, kemi)).toBe(false);
    expect(await peopleOf(ada)).toEqual([]);
    await db.delete(blocks).where(and(eq(blocks.blockerId, kemi.id), eq(blocks.blockedId, ada.id)));
  });

  it("a brand's DMs never make anyone a brand's people", async () => {
    const [owner, fan] = [await person("owner"), await person("fan")];
    const brand = await makeBrand(owner);
    // Both sides written and open, straight in: how a brand gets to DM someone isn't the point here.
    const [thread] = await db.insert(chatThreads).values({ kind: "dm", dmKey: dmKey(fan.id, brand.id), lastMessageAt: new Date() }).returning();
    await db.insert(chatMembers).values([fan, brand].map((u) => ({ threadId: thread.id, userId: u.id, wroteAt: new Date() })));
    expect((await yourPeople(fan.id)).has(brand.id)).toBe(false);
    expect((await yourPeople(brand.id)).has(fan.id)).toBe(false);
  });

  it("every reader sees it: the friends board, search, crew invites from my people only, and the DM rule", async () => {
    const [ada, kemi] = [await person("ada"), await person("kemi")];
    const threadId = await request(ada, kemi);
    await answerRequest(kemi, threadId, "accept");

    // The board lists people who've scored.
    const today = lagosDay();
    await db.insert(partyDays).values({ userId: kemi.id, day: today, week: weekOf(today), points: 5, parties: 1 });
    const board = (await app.inject({ url: "/leaderboards/friends?period=all", headers: as(ada) })).json();
    expect(board.rows.map((r: { person: { id: string } }) => r.person.id)).toContain(kemi.id);

    const found = peopleSearchResponseSchema.parse((await app.inject({ url: `/users/search?q=${encodeURIComponent(kemi.handle)}`, headers: as(ada) })).json()).people;
    expect(found[0]).toMatchObject({ id: kemi.id, yourPeople: true, relationship: "you_message_each_other", canMessage: true, messageIsRequest: false });

    await app.inject({ method: "PATCH", url: "/me/privacy", headers: as(kemi), payload: { crewInvitesFrom: "people" } });
    const crewId = (await app.inject({ method: "POST", url: "/crews", headers: as(ada), payload: { name: "Tied crew" } })).json().id;
    const invited = await app.inject({ method: "POST", url: `/crews/${crewId}/invites`, headers: as(ada), payload: { userIds: [kemi.id] } });
    expect(invited.statusCode, invited.body).toBeLessThan(300);
    const listed = (await app.inject({ url: "/me/crew-invites", headers: as(kemi) })).json();
    expect(listed[0]).toMatchObject({ invitedBy: { id: ada.id }, connected: true });

    expect(await dmPermissionBetween(db, kemi, ada)).toBe("direct");
    expect(await dmPermissionBetween(db, ada, kemi)).toBe("direct");
  });
});

describe("challenges from anywhere", () => {
  it("search with for=challenge marks who can be challenged, your people first; a brand can't be", async () => {
    const word = `Chl${tag}`;
    const me = await person("me");
    const [friend, stranger] = [await person("f", { displayName: `${word} Friend` }), await person("s", { displayName: `${word} Stranger` })];
    const brand = await makeBrand(await person("bo"));
    await db.update(users).set({ displayName: `${word} Brand` }).where(eq(users.id, brand.id));
    const threadId = await request(friend, me);
    await answerRequest(me, threadId, "accept");

    const res = await app.inject({ url: `/users/search?q=${encodeURIComponent(word)}&for=challenge`, headers: as(me) });
    const people = peopleSearchResponseSchema.parse(res.json()).people;
    expect(people[0].id).toBe(friend.id);
    const markOf = (u: User) => people.find((p) => p.id === u.id);
    expect(markOf(friend)).toMatchObject({ challenge: { state: "can_challenge" }, messageIsRequest: false });
    expect(markOf(stranger)).toMatchObject({ challenge: { state: "can_challenge" }, messageIsRequest: true });
    expect(markOf(brand)).toMatchObject({ challenge: { state: "refused", reason: "brand" } });
    expect(markOf(friend)!.crewInvite).toBeUndefined();
    // Without for=challenge, no marks.
    const plain = peopleSearchResponseSchema.parse((await app.inject({ url: `/users/search?q=${encodeURIComponent(word)}`, headers: as(me) })).json()).people;
    expect(plain.every((p) => p.challenge === undefined)).toBe(true);
    // An unknown purpose is refused.
    expect((await app.inject({ url: `/users/search?q=${encodeURIComponent(word)}&for=party`, headers: as(me) })).statusCode).toBe(400);
  });

  it("GET /me/climb/runs/challengeable: today's ended runs of my own, newest first; empty with none", async () => {
    const me = await person("runner");
    const list = async () => challengeableRunsResponseSchema.parse((await app.inject({ url: "/me/climb/runs/challengeable", headers: as(me) })).json());
    expect((await list()).runs).toEqual([]);

    const start = async () => (await app.inject({ method: "POST", url: "/climb/runs", headers: as(me) })).json().run.id as string;
    const first = await start();
    expect((await list()).runs).toEqual([]); // still being played
    const now = Date.now();
    await db.update(climbRuns).set({ status: "missed", points: 10, stagesCleared: 1, startedAt: new Date(now - 120_000), endedAt: new Date(now - 60_000) }).where(eq(climbRuns.id, first));
    const second = await start();
    await db.update(climbRuns).set({ status: "missed", points: 30, stagesCleared: 2, startedAt: new Date(now - 50_000), endedAt: new Date(now - 10_000) }).where(eq(climbRuns.id, second));
    const yesterday = await start();
    await db.update(climbRuns).set({ status: "missed", day: "2000-01-01", endedAt: new Date(now - 5_000) }).where(eq(climbRuns.id, yesterday));

    const { runs, day } = await list();
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(runs.map((r) => r.id)).toEqual([second, first]);
    expect(runs[0]).toMatchObject({ points: 30, stagesCleared: 2, timeMs: 40_000 });
    expect(runs[0].stageCount).toBeGreaterThan(0);
  });

  it("a challenge card is the challenger's line: accepted, the two are each other's people", async () => {
    const [ada, bola] = [await person("ada"), await person("bola")];
    const runId = (await app.inject({ method: "POST", url: "/climb/runs", headers: as(ada) })).json().run.id;
    await db.update(climbRuns).set({ status: "missed", endedAt: new Date() }).where(eq(climbRuns.id, runId));
    const sent = await app.inject({ method: "POST", url: "/challenges", headers: as(ada), payload: { runId, invitees: [bola.id] } });
    expect(sent.statusCode, sent.body).toBe(201);
    expect(await tied(ada, bola)).toBe(false); // a request until Bola answers
    const [thread] = await db.select().from(chatThreads).where(eq(chatThreads.dmKey, dmKey(ada.id, bola.id)));
    await answerRequest(bola, thread.id, "accept");
    expect(await tied(ada, bola)).toBe(true);
  });

  it("POST /challenges to a brand says why", async () => {
    const me = await person("dare");
    const brand = await makeBrand(await person("bo"));
    const runId = (await app.inject({ method: "POST", url: "/climb/runs", headers: as(me) })).json().run.id;
    await db.update(climbRuns).set({ status: "missed", endedAt: new Date() }).where(eq(climbRuns.id, runId));
    const res = await app.inject({ method: "POST", url: "/challenges", headers: as(me), payload: { runId, invitees: [brand.id] } });
    expect([res.statusCode, res.json()]).toEqual([403, { error: "cannot_challenge", details: { userId: brand.id, reason: "brand" } }]);
  });
});
