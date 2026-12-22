/**
 * Message pushes (22 Dec 2026): a DM's line and, for members with the crew's alerts on, a crew's. Batching and the
 * gap per thread, who's left out (in the thread, blocked, muted, mentioned), the daily cap and quiet hours, a
 * brand's team, and the admin's test push.
 */
import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  adminActions, blocks, brandMembers, chatMembers, chatMessages, contactMatches, crewMembers, crewThreadId, db, deliverDueNudges, deviceTokens, emitChatLine, emitMentions, nudge, nudges,
  openDm, personMutes, postMessage, sendTestPush, setNudgeConfig, threadById, users, parties, partyPlayers,
  type ChatSender, type DeliveryDeps, type PushMessage, type User,
} from "@contestly/db";
import { makeRedis, QUEUE_PREFIX } from "@contestly/queue";
import { DEFAULT_CHAT_CONFIG, DEFAULT_NUDGE_CONFIG, QUEUES, type NotifyJob } from "@contestly/shared";
import { LogPushSender } from "../../worker/src/push/log.js";
import { as, makeBrand, makeUser, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let seq = 0;
const MIN = 60_000;
const person = async (name: string, extra: Partial<typeof users.$inferInsert> = {}) => {
  const u = await makeUser(`${name.toLowerCase()}${++seq}`, { displayName: name, ...extra });
  await db.insert(deviceTokens).values({ userId: u.id, installId: randomUUID(), platform: "android", token: `tok:${u.id}`, appVersion: "1.0.0", permission: "granted" });
  return u;
};
const knows = (a: User, b: User) => db.insert(contactMatches).values({ userId: a.id, contactUserId: b.id });

/** What the inbox room does with a line: post it, then the jobs' emitters. */
async function say(from: ChatSender, threadId: string, text: string, sticker?: string) {
  const posted = await postMessage({ thread: (await threadById(threadId))!, sender: from, clientMsgId: randomUUID(), ...(sticker ? { sticker } : { text }) }, { cfg: DEFAULT_CHAT_CONFIG, voiceUploaded: async () => true });
  await emitChatLine(posted.message.id, posted.mentionedUserIds);
  if (posted.mentionedUserIds.length) await emitMentions(threadId, from.id, posted.mentionedUserIds);
  return posted.message;
}

const sent: PushMessage[] = [];
const watching = new Set<string>();
/** The worker's tick, `later` ms from now (past the 30 seconds that count as just read, unless said). */
const tick = (later = MIN) => {
  const deps: DeliveryDeps = {
    push: { name: "fake", send: async (m) => (sent.push(m), { ok: true }) },
    connected: async () => false, banner: async () => false, inPartyRoom: async () => false,
    watchingThread: async (threadId, userId) => watching.has(`${threadId}:${userId}`), now: () => new Date(Date.now() + later),
  };
  return deliverDueNudges(deps, 5000);
};
const pushesTo = (u: User) => sent.filter((m) => m.token === `tok:${u.id}`);
const rows = (u: User, kind: "dm_message" | "crew_message" | "mention") => db.select().from(nudges).where(and(eq(nudges.userId, u.id), eq(nudges.kind, kind))).orderBy(nudges.createdAt);

const NO_QUIET = { ...DEFAULT_NUDGE_CONFIG, quietHours: { startHour: 0, endHour: 0 } };
beforeAll(async () => {
  ({ app } = await testApp());
  await setNudgeConfig(NO_QUIET);
});
afterAll(async () => {
  await setNudgeConfig(DEFAULT_NUDGE_CONFIG);
  await app.close();
});

/** Two contacts with an open DM. */
async function pair() {
  const [kemi, ada] = [await person("Kemi"), await person("Ada")];
  await knows(kemi, ada);
  return { kemi, ada, threadId: (await openDm(kemi, ada)).threadId };
}

describe("a new DM", () => {
  it("pushes the first line of a thread just opened, to the other person only, and opens the DM", async () => {
    const { kemi, ada, threadId } = await pair();
    await say(kemi, threadId, "You around tonight?");
    await tick(0); // no waiting: they haven't read a thread they didn't open
    expect(pushesTo(ada)).toMatchObject([{ title: "Kemi", body: "You around tonight?", data: { kind: "dm_message", deepLink: `contestly://chats/dm/${kemi.handle}` } }]);
    expect(pushesTo(kemi)).toHaveLength(0);
  });

  it("folds what comes while one waits, then at most one every 2 minutes per thread", async () => {
    const { kemi, ada, threadId } = await pair();
    for (const text of ["One", "Two", "Three"]) await say(kemi, threadId, text);
    await tick();
    expect(pushesTo(ada).map((m) => m.body)).toEqual(["One … and 2 more"]);
    const [first] = await rows(ada, "dm_message");
    await say(kemi, threadId, "", "🎉");
    await say(kemi, threadId, "Five");
    const [, second] = await rows(ada, "dm_message");
    expect(second.dueAt.getTime()).toBe(first.decidedAt!.getTime() + 2 * MIN);
    await tick(2 * MIN);
    expect(pushesTo(ada)).toHaveLength(1);
    await tick(3 * MIN + 1000);
    expect(pushesTo(ada).map((m) => m.body)).toEqual(["One … and 2 more", "Sent a sticker … and 1 more"]);
  });

  it("isn't sent to someone with the thread open, who read it in the last 30 seconds, or who has read it all", async () => {
    const reasons = async (setUp: (t: Awaited<ReturnType<typeof pair>>) => unknown, later: number) => {
      const t = await pair();
      await say(t.kemi, t.threadId, "Hey");
      await setUp(t);
      await tick(later);
      const [r] = await rows(t.ada, "dm_message");
      return [r.status, r.skipReason];
    };
    const read = (at: Date) => (t: { threadId: string; ada: User }) => db.update(chatMembers).set({ lastReadAt: at }).where(and(eq(chatMembers.threadId, t.threadId), eq(chatMembers.userId, t.ada.id)));
    expect(await reasons((t) => watching.add(`${t.threadId}:${t.ada.id}`), MIN)).toEqual(["skipped", "not_needed"]);
    expect(await reasons(read(new Date(Date.now() - 5000)), 0)).toEqual(["skipped", "not_needed"]);
    expect(await reasons(read(new Date(Date.now() + 5000)), 10 * MIN)).toEqual(["skipped", "not_needed"]);
    expect(await reasons(read(new Date(Date.now() - 5 * MIN)), 0)).toEqual(["sent", null]);
  });

  it("never reaches someone who muted or blocked the sender, before the line or while it waits; nor quotes a removed line", async () => {
    const muted = await pair();
    await db.insert(personMutes).values({ userId: muted.ada.id, mutedUserId: muted.kemi.id });
    await say(muted.kemi, muted.threadId, "Hey");
    const waiting = await pair();
    await say(waiting.kemi, waiting.threadId, "Hey");
    await db.insert(blocks).values({ blockerId: waiting.ada.id, blockedId: waiting.kemi.id });
    const removed = await pair();
    const line = await say(removed.kemi, removed.threadId, "Something rude");
    await db.update(chatMessages).set({ hiddenAt: new Date() }).where(eq(chatMessages.id, line.id));
    await tick();
    expect((await rows(muted.ada, "dm_message"))[0]).toMatchObject({ status: "skipped", skipReason: "muted" });
    expect((await rows(waiting.ada, "dm_message"))[0]).toMatchObject({ status: "skipped", skipReason: "blocked" });
    expect((await rows(removed.ada, "dm_message"))[0].status).toBe("withdrawn");
    for (const t of [muted, waiting, removed]) expect(pushesTo(t.ada)).toHaveLength(0);
  });

  it("a line that mentions them sends the mention instead", async () => {
    const { kemi, ada, threadId } = await pair();
    await say(kemi, threadId, `@${ada.handle} look`);
    await tick();
    expect(await rows(ada, "dm_message")).toHaveLength(0);
    expect(pushesTo(ada).map((m) => m.data.kind)).toEqual(["mention"]);
  });

  it("is outside the daily cap both ways, and keeps quiet hours", async () => {
    const { kemi, ada, threadId } = await pair();
    const cancelled = (n: number) => nudge(db, { userId: ada.id, kind: "party_cancelled", data: { partyId: randomUUID(), title: "Quiz", reason: "host_cancelled", forHost: false }, dedupeKey: `cap-${n}` });
    await say(kemi, threadId, "Before");
    await tick();
    for (let i = 0; i < 4; i++) await cancelled(i);
    await tick();
    expect(pushesTo(ada)).toHaveLength(4); // the DM, and the day's three
    await say(kemi, threadId, "After the cap");
    await tick(5 * MIN);
    expect(pushesTo(ada)).toHaveLength(5);

    const night = await pair();
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: night.ada.timeZone, hour: "2-digit", hourCycle: "h23" }).format(new Date(Date.now() + MIN)));
    await setNudgeConfig({ ...NO_QUIET, quietHours: { startHour: hour, endHour: (hour + 2) % 24 } });
    await say(night.kemi, night.threadId, "Asleep?");
    await tick();
    await setNudgeConfig(NO_QUIET);
    expect((await rows(night.ada, "dm_message"))[0]).toMatchObject({ status: "skipped", skipReason: "quiet_hours" });
  });

  it("Messages in Me's notifications turns it off", async () => {
    const { kemi, ada, threadId } = await pair();
    const res = await app.inject({ method: "PATCH", url: "/me/notifications", headers: as(ada), payload: { toggles: { messages: false } } });
    expect(res.json().toggles).toMatchObject({ messages: false, people: true });
    await say(kemi, threadId, "Hey");
    await tick();
    expect((await rows(ada, "dm_message"))[0]).toMatchObject({ skipReason: "toggle_off" });
  });

  it("to a brand reaches its team, and the brand's own line everyone but whoever wrote it", async () => {
    const [owner, viewer, fan] = [await person("Owner"), await person("Viewer"), await person("Fan")];
    const brand = await makeBrand(owner, { verified: true });
    await db.insert(brandMembers).values({ brandId: brand.id, userId: viewer.id, role: "viewer" });
    const [p] = await db.insert(parties).values({ createdByUserId: owner.id, brandId: brand.id, title: "Quiz", lanes: ["Football"], maxPlayers: 10, funding: "host", split: [100], status: "finished", startsAt: new Date() }).returning();
    await db.insert(partyPlayers).values({ partyId: p.id, userId: fan.id });
    const asTheBrand: ChatSender = { ...brand, sentBy: owner.id };
    const { threadId } = await openDm(asTheBrand, fan);
    await say(asTheBrand, threadId, "Thanks for playing");
    await tick();
    expect(pushesTo(fan)).toHaveLength(1);
    await say(fan, threadId, `Hi @${brand.handle}`);
    // A teammate reading the brand's inbox is no sign the others are there; only nothing left unread is.
    await tick();
    for (const u of [owner, viewer]) expect(pushesTo(u).filter((m) => m.data.kind === "dm_message")).toMatchObject([{ title: "Fan", data: { deepLink: `contestly://chats/dm/${fan.handle}?as=${brand.id}` } }]);
    expect(pushesTo(fan)).toHaveLength(1);
  });
});

describe("crew message alerts", () => {
  async function crew() {
    const [kemi, ada, bola] = [await person("Kemi"), await person("Ada"), await person("Bola")];
    const { id } = (await app.inject({ method: "POST", url: "/crews", headers: as(kemi), payload: { name: "Lagos Quiz Crew" } })).json();
    const threadId = await crewThreadId(db, id);
    for (const u of [ada, bola]) {
      await db.insert(crewMembers).values({ crewId: id, userId: u.id });
      await db.insert(chatMembers).values({ threadId, userId: u.id, lastReadAt: new Date(0) });
    }
    const alerts = (u: User, on: boolean) => app.inject({ method: "PATCH", url: `/crews/${id}/alerts`, headers: as(u), payload: { on } });
    return { id, threadId, kemi, ada, bola, alerts };
  }

  it("are off until a member turns them on, for themselves only", async () => {
    const c = await crew();
    expect((await app.inject({ url: `/crews/${c.id}`, headers: as(c.ada) })).json().alerts).toBe(false);
    expect((await c.alerts(c.ada, true)).json().alerts).toBe(true);
    expect((await app.inject({ url: `/crews/${c.id}`, headers: as(c.bola) })).json().alerts).toBe(false);
    expect((await c.alerts(await person("Outsider"), true)).statusCode).toBe(404);
    await say(c.kemi, c.threadId, "Who's in?");
    await tick();
    expect(pushesTo(c.ada)).toMatchObject([{ title: "Lagos Quiz Crew", body: "Kemi: Who's in?", data: { deepLink: `contestly://chats/crew/${c.id}` } }]);
    for (const u of [c.kemi, c.bola]) expect(pushesTo(u)).toHaveLength(0);
  });

  it("batch per crew, one every 5 minutes at most", async () => {
    const c = await crew();
    await c.alerts(c.ada, true);
    await say(c.kemi, c.threadId, "One");
    await say(c.bola, c.threadId, "Two");
    await tick();
    expect(pushesTo(c.ada).map((m) => m.body)).toEqual(["Kemi: One … and 1 more"]);
    await say(c.bola, c.threadId, "Three");
    await tick(5 * MIN);
    expect(pushesTo(c.ada)).toHaveLength(1);
    await tick(6 * MIN + 1000);
    expect(pushesTo(c.ada).map((m) => m.body)).toEqual(["Kemi: One … and 1 more", "Bola: Three"]);
  });

  it("a mention comes through with alerts off, and replaces the alert with them on", async () => {
    const c = await crew();
    await c.alerts(c.ada, true);
    await say(c.kemi, c.threadId, `@${c.ada.handle} @${c.bola.handle} tonight?`);
    await tick();
    for (const u of [c.ada, c.bola]) expect(pushesTo(u).map((m) => m.data.kind)).toEqual(["mention"]);
  });

  it("leaves out whoever has it open, muted the author, or turned it off again meanwhile", async () => {
    const c = await crew();
    for (const u of [c.kemi, c.ada, c.bola]) await c.alerts(u, true);
    await db.insert(personMutes).values({ userId: c.ada.id, mutedUserId: c.kemi.id });
    watching.add(`${c.threadId}:${c.bola.id}`);
    await say(c.kemi, c.threadId, "Hey");
    await tick();
    for (const u of [c.kemi, c.ada, c.bola]) expect(pushesTo(u)).toHaveLength(0);
    watching.clear();
    await say(c.kemi, c.threadId, "Hey again");
    await c.alerts(c.bola, false);
    await tick(10 * MIN);
    expect((await rows(c.bola, "crew_message")).map((r) => r.status)).toEqual(["skipped", "withdrawn"]);
  });
});

describe("POST /admin/push/test", () => {
  it("is a super admin's, logged, and says what became of it on each device", async () => {
    const [boss, admin, them] = [await makeUser("boss", { adminRole: "super_admin" }), await makeUser("plain", { adminRole: "admin" }), await person("Them")];
    await db.insert(deviceTokens).values([
      { userId: them.id, installId: randomUUID(), platform: "ios", token: `invalid-${randomUUID()}`, appVersion: "1.1.0", permission: "granted" },
      { userId: them.id, installId: randomUUID(), platform: "web", token: null, appVersion: "1.2.0", permission: "granted" },
      { userId: them.id, installId: randomUUID(), platform: "ios", token: `tok-${randomUUID()}`, appVersion: "1.3.0", permission: "denied" },
    ]);
    const call = (u: User, userId = them.id) => app.inject({ method: "POST", url: "/admin/push/test", headers: as(u), payload: { userId } });
    expect((await call(admin)).json().error).toBe("super_admin_only");
    expect((await call(boss, randomUUID())).statusCode).toBe(404);

    // The worker's end of it, with the log provider.
    const connection = makeRedis();
    const worker = new Worker<NotifyJob>(QUEUES.notify, async (job) => (job.data.kind === "push_test" ? sendTestPush(new LogPushSender(), job.data.userId) : undefined), { connection, prefix: QUEUE_PREFIX });
    const res = await call(boss);
    await worker.close();
    await connection.quit();
    expect(res.statusCode).toBe(200);
    const outcomes = Object.fromEntries(res.json().devices.map((d: { appVersion: string; outcome: string }) => [d.appVersion, d.outcome]));
    expect(outcomes).toEqual({ "1.0.0": "sent", "1.1.0": "refused", "1.2.0": "no_token", "1.3.0": "not_allowed" });
    expect(res.json()).toMatchObject({ provider: "log", projectId: null });
    expect(res.body).not.toContain("tok:");
    expect(await db.select().from(adminActions).where(and(eq(adminActions.targetId, them.id), eq(adminActions.action, "user.push_test")))).toMatchObject([{ adminUserId: boss.id }]);
  });
});
