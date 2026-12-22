/** Crew invites to anyone (22 Dec 2026): who can't be asked and why, the marks search puts on people, and the invite's push. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { blocks, contactMatches, crewInvites, db, deliverDueNudges, nudges, setNudgeConfig, setSocialConfig, users, type User } from "@contestly/db";
import { CREW_INVITE_DECLINE_DAYS, DEFAULT_NUDGE_CONFIG, DEFAULT_SOCIAL_CONFIG, crewInvitesSchema, peopleSearchResponseSchema } from "@contestly/shared";
import { as, makeBrand, makeUser, tag, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let seq = 0;
const person = (name: string, extra: Partial<typeof users.$inferInsert> = {}) => makeUser(`${name}${++seq}`, extra);
const crewOf = async (u: User): Promise<string> => (await app.inject({ method: "POST", url: "/crews", headers: as(u), payload: { name: "Lagos Quiz Crew" } })).json().id;
const invite = (from: User, crewId: string, ...to: User[]) => app.inject({ method: "POST", url: `/crews/${crewId}/invites`, headers: as(from), payload: { userIds: to.map((u) => u.id) } });
const answer = (u: User, crewId: string, what: "accept" | "decline") => app.inject({ method: "POST", url: `/crews/${crewId}/invite/${what}`, headers: as(u) });
const peopleOnly = (u: User) => app.inject({ method: "PATCH", url: "/me/privacy", headers: as(u), payload: { crewInvitesFrom: "people" } });
const knows = (a: User, b: User) => db.insert(contactMatches).values({ userId: a.id, contactUserId: b.id });
const nudgesOf = (u: User) => db.select().from(nudges).where(and(eq(nudges.userId, u.id), eq(nudges.kind, "crew_invite")));

beforeAll(async () => {
  ({ app } = await testApp());
});
afterAll(async () => {
  await setSocialConfig(DEFAULT_SOCIAL_CONFIG);
  await setNudgeConfig(DEFAULT_NUDGE_CONFIG);
  await app.close();
});

describe("who a crew can invite", () => {
  it("anyone signed up; a stranger is told they don't know who asked", async () => {
    const [kemi, stranger, friend] = [await person("kemi"), await person("stranger"), await person("friend")];
    await knows(kemi, friend);
    const crewId = await crewOf(kemi);
    expect((await invite(kemi, crewId, stranger, friend)).json().invited).toBe(2);
    const seenBy = async (u: User) => crewInvitesSchema.parse((await app.inject({ url: "/me/crew-invites", headers: as(u) })).json())[0];
    expect(await seenBy(stranger)).toMatchObject({ invitedBy: { id: kemi.id }, connected: false });
    expect(await seenBy(friend)).toMatchObject({ connected: true });
    expect((await answer(stranger, crewId, "accept")).json().joined).toBe(true);
  });

  it("never a guest, a brand, a system, sim, banned or blocked account", async () => {
    const [kemi, blocker, blocked] = [await person("kemi"), await person("blocker"), await person("blocked")];
    const crewId = await crewOf(kemi);
    await db.insert(blocks).values([{ blockerId: blocker.id, blockedId: kemi.id }, { blockerId: kemi.id, blockedId: blocked.id }]);
    const refused = [
      await person("guest", { isGuest: true }), await makeBrand(await person("owner")), await person("system", { isSystem: true }),
      await person("sim", { isSim: true }), await person("banned", { bannedAt: new Date() }), blocker, blocked,
    ];
    const fine = await person("fine");
    for (const u of refused) {
      const res = await invite(kemi, crewId, fine, u);
      expect([res.statusCode, res.json()]).toEqual([403, { error: "cannot_invite", details: { userIds: [u.id] } }]);
    }
    expect(await nudgesOf(fine)).toHaveLength(0); // a refused request asks nobody
  });

  it("not someone who only takes invites from their people, unless they're connected", async () => {
    const [kemi, shy] = [await person("kemi"), await person("shy")];
    const crewId = await crewOf(kemi);
    expect((await app.inject({ url: "/me/privacy", headers: as(shy) })).json()).toEqual({ crewInvitesFrom: "anyone" });
    expect((await peopleOnly(shy)).json()).toEqual({ crewInvitesFrom: "people" });
    const res = await invite(kemi, crewId, shy);
    expect([res.statusCode, res.json().error]).toEqual([403, "invites_people_only"]);
    await knows(shy, kemi);
    expect((await invite(kemi, crewId, shy)).statusCode).toBe(201);
  });

  it("not someone who said no to this crew in the last 30 days; a block isn't a no", async () => {
    const [kemi, ada] = [await person("kemi"), await person("ada")];
    const [crewId, other] = [await crewOf(kemi), await crewOf(kemi)];
    await invite(kemi, crewId, ada);
    await answer(ada, crewId, "decline");
    const res = await invite(kemi, crewId, ada);
    expect([res.statusCode, res.json().error]).toEqual([409, "recently_declined"]);
    expect((await invite(kemi, other, ada)).statusCode).toBe(201); // another crew may ask
    await db.update(crewInvites).set({ respondedAt: new Date(Date.now() - (CREW_INVITE_DECLINE_DAYS + 1) * 86_400_000) }).where(eq(crewInvites.crewId, crewId));
    expect((await invite(kemi, crewId, ada)).statusCode).toBe(201);

    await app.inject({ method: "POST", url: `/users/${ada.id}/block`, headers: as(kemi) });
    expect((await db.select().from(crewInvites).where(eq(crewInvites.crewId, crewId)))[0]).toMatchObject({ status: "dismissed", respondedAt: null });
  });

  it("at most so many strangers in 24 hours, across crews; people they know don't count", async () => {
    await setSocialConfig({ ...DEFAULT_SOCIAL_CONFIG, crewInvitesToStrangersPerDay: 2 });
    const [kemi, a, b, c, friend] = [await person("kemi"), await person("a"), await person("b"), await person("c"), await person("friend")];
    await knows(kemi, friend);
    const [one, two] = [await crewOf(kemi), await crewOf(kemi)];
    expect((await invite(kemi, one, a, b, c)).statusCode).toBe(429); // all or nothing
    await invite(kemi, one, a);
    await invite(kemi, two, b);
    const res = await invite(kemi, one, c);
    expect([res.statusCode, res.json().error]).toEqual([429, "invite_limit"]);
    expect(res.json().details.retryAfterSeconds).toBeGreaterThan(86_000);
    expect((await app.inject({ method: "POST", url: "/crews", headers: as(kemi), payload: { name: "Third", inviteUserIds: [c.id] } })).statusCode).toBe(429);
    expect((await invite(kemi, one, friend)).statusCode).toBe(201);
    await db.update(crewInvites).set({ createdAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(crewInvites.inviteeId, a.id));
    expect((await invite(kemi, one, c)).statusCode).toBe(201);
    await setSocialConfig(DEFAULT_SOCIAL_CONFIG);
  });
});

describe("search for a crew's Invite", () => {
  it("says who's in, asked, free to ask, or why not", async () => {
    const [kemi, member, asked, free, shy, declined] = [await person("kemi"), await person("zed"), await person("zed"), await person("zed"), await person("zed"), await person("zed")];
    const crewId = await crewOf(kemi);
    await invite(kemi, crewId, member, asked, declined);
    await answer(member, crewId, "accept");
    await answer(declined, crewId, "decline");
    await peopleOnly(shy);
    const search = (u: User, crew: string) => app.inject({ url: `/users/search?q=t${tag}_zed&for=crew:${crew}`, headers: as(u) });
    const marks = async (crew: string) => new Map(peopleSearchResponseSchema.parse((await search(kemi, crew)).json()).people.map((p) => [p.id, p.crewInvite]));
    const here = await marks(crewId);
    expect([member, asked, free, shy, declined].map((u) => here.get(u.id))).toEqual([
      { state: "member" }, { state: "invited" }, { state: "can_invite" }, { state: "refused", reason: "invites_people_only" }, { state: "refused", reason: "recently_declined" },
    ]);
    const fresh = await marks("new");
    expect([asked, declined].map((u) => fresh.get(u.id)?.state)).toEqual(["can_invite", "can_invite"]);
    expect((await search(member, crewId)).json().error).toBe("crew_admins_only");
    expect((await search(free, crewId)).statusCode).toBe(404);
    expect((await app.inject({ url: `/users/search?q=t${tag}_zed`, headers: as(kemi) })).json().people[0]).not.toHaveProperty("crewInvite");
  });
});

describe("the invite's push", () => {
  it("one per invite, opening it, inside the daily cap; gone once it's answered", async () => {
    const [kemi, ada, bola] = [await person("Kemi", { displayName: "Kemi" }), await person("ada"), await person("bola")];
    const crewId = await crewOf(kemi);
    await invite(kemi, crewId, ada, bola);
    await invite(kemi, crewId, ada); // already asked: nothing new
    expect(await nudgesOf(ada)).toMatchObject([{ category: "people", title: "Kemi invited you to Lagos Quiz Crew", deepLink: `contestly://chats/crew-invite/${crewId}` }]);
    await answer(bola, crewId, "accept");
    await setNudgeConfig({ ...DEFAULT_NUDGE_CONFIG, dailyPushCap: 0, quietHours: { startHour: 0, endHour: 0 } });
    await deliverDueNudges({
      push: { name: "fake", send: async () => ({ ok: true }) }, connected: async () => false, banner: async () => false, inPartyRoom: async () => false, watchingThread: async () => false,
    }, 5000);
    expect((await nudgesOf(ada))[0]).toMatchObject({ status: "skipped", skipReason: "daily_cap" });
    expect((await nudgesOf(bola))[0].status).toBe("withdrawn");
  });
});
