/**
 * Climb challenges (ADR 0019 as amended by ADR 0020 decision 13) against the real database: making one from a run
 * played today and what's refused; the rounds fixed up front (the challenger's own as played, the rest generated);
 * the card in each DM and its state from each side; playing the same rounds once; scores hidden until you've played;
 * a replay identical round for round for every game type; a challenge run kept out of the Climb's days, streak,
 * weeks, boards and bests; the feed and the head-to-head (no new nudge); ranking by points then time; declining; the
 * expiry and the worker recording it; a new run ending a challenge run; the console's list; and the admin config.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, asc, eq, isNull } from "drizzle-orm";
import {
  adminActions, chatMessages, climbDays, climbRounds, climbRuns, climbWeeks, db, expireChallengeInvites, feedEvents, getChallengeConfig, messagesPage, nudges,
  runChallengeInvitees, runChallengeRounds, runChallenges, sql, users, type User,
} from "@contestly/db";
import { roundReveal } from "@contestly/game";
import { CLIMB_GAME_TYPES, DEFAULT_CHALLENGE_CONFIG, DEFAULT_CLIMB_LADDER, type ClimbGameType, type ClimbLadderInput, type NudgeKind } from "@contestly/shared";
import { as, makeBrand, makeUser, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let n = 0;
const person = (p: string, extra: Partial<User> = {}) => makeUser(`rc${p}${++n}`, extra);
const call = (u: User, method: "GET" | "POST" | "PUT", url: string, payload?: object) => app.inject({ method, url, headers: as(u), payload });
const nudgesOf = (u: User, kind: NudgeKind) => db.select().from(nudges).where(and(eq(nudges.userId, u.id), eq(nudges.kind, kind)));

/** The answer a perfect player sends, from the stored round's reveal. */
function perfect(type: ClimbGameType, payload: unknown): unknown {
  const r = roundReveal(type, payload) as any;
  switch (type) {
    case "pattern": return { index: r.correctIndex };
    case "scramble": return { word: r.word.toUpperCase() };
    case "word_hunt": return { words: r.words };
    case "quick_maths": return { value: r.value };
    case "memory": case "pattern_recall": return { sequence: r.sequence };
    case "word_search": return { found: r.placements.map((p: any) => ({ word: p.word, cells: p.cells })) };
  }
}

/** Answer the run's next round, right or wrong; a round waiting behind its pause is opened now. */
async function answer(u: User, runId: string, right: boolean) {
  await db.update(climbRounds).set({ opensAt: new Date(Date.now() - 1000), closesAt: new Date(Date.now() + 60_000) })
    .where(and(eq(climbRounds.runId, runId), isNull(climbRounds.correct)));
  const [round] = await db.select().from(climbRounds).where(and(eq(climbRounds.runId, runId), isNull(climbRounds.correct)));
  const res = await call(u, "POST", `/climb/runs/${runId}/answer`, { roundId: round.id, answer: right ? perfect(round.gameType as ClimbGameType, round.payload) : {} });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}
/** Play a run: stage 1 right (2 of 3 clears it) when `clearFirst`, then wrong until it's missed. Its final state. */
async function play(u: User, runId: string, clearFirst: boolean) {
  if (clearFirst) for (let i = 0; i < 2; i++) await answer(u, runId, true);
  let out;
  do out = await answer(u, runId, false); while (out.run.status === "active");
  return out.run;
}
/** Answer every round right until the run ends. */
async function playAllRight(u: User, runId: string) {
  let out;
  do out = await answer(u, runId, true); while (out.run.status === "active");
  return out.run;
}
/** A run's rounds in play order: what was played, round for round. */
const roundsOf = async (runId: string) =>
  (await db.select().from(climbRounds).where(eq(climbRounds.runId, runId)).orderBy(asc(climbRounds.seq))).map((r) => ({ stageIdx: r.stageIdx, gameType: r.gameType, payload: r.payload }));
/** A finished run of the challenger's own, today. */
async function ownRun(u: User, clearFirst = false) {
  const started = (await call(u, "POST", "/climb/runs")).json();
  return play(u, started.run.id, clearFirst);
}
async function challenge(from: User, runId: string, invitees: User[], extra: Record<string, unknown> = {}) {
  const res = await call(from, "POST", "/challenges", { runId, invitees: invitees.map((x) => x.id), ...extra });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}
const card = async (u: User, id: string) => (await call(u, "GET", `/challenges/${id}`)).json();
const dmLines = async (a: User, b: User) => {
  const [invite] = await db.select().from(runChallengeInvitees).where(eq(runChallengeInvitees.userId, b.id));
  return messagesPage(invite.threadId, { limit: 50, viewerId: a.id });
};

beforeAll(async () => { ({ app } = await testApp()); });
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("making a challenge", () => {
  it("from a run played today: every round fixed up front, the challenger's own as they played them; a card in the invitee's DM", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const run = await ownRun(ada, true);
    const made = await challenge(ada, run.id, [kemi], { message: "Beat this" });
    expect(made).toMatchObject({ state: "pending", message: "Beat this", challengerResult: { stagesCleared: 1, points: run.points }, you: { role: "challenger", answer: null, canPlay: false } });
    expect(made.challengerResult.timeMs).toBe(Date.parse(run.endedAt) - Date.parse(run.startedAt));
    expect(made.invitees).toEqual([expect.objectContaining({ person: expect.objectContaining({ id: kemi.id }), answer: "pending", result: null })]);

    const [row] = await db.select().from(runChallenges).where(eq(runChallenges.id, made.id));
    expect(row).toMatchObject({ challengerUserId: ada.id, sourceRunId: run.id, ladderVersion: run.ladderVersion });
    const stored = await db.select().from(runChallengeRounds).where(eq(runChallengeRounds.challengeId, made.id));
    expect(stored.length).toBe(made.stageCount * 3); // the default ladder: three rounds a stage, all fillable
    const played = await db.select().from(climbRounds).where(eq(climbRounds.runId, run.id)).orderBy(asc(climbRounds.seq));
    const stageOne = played.filter((r) => r.stageIdx === 0);
    for (const [i, r] of stageOne.entries()) {
      expect(stored.find((s) => s.stageIdx === 0 && s.roundIdx === i)).toMatchObject({ gameType: r.gameType, payload: r.payload });
    }

    const { messages } = await dmLines(kemi, kemi);
    const cardLine = messages.find((m) => m.kind === "challenge_card")!;
    expect(cardLine).toMatchObject({ text: "Beat this", challenge: { id: made.id, state: "pending", cardUrl: `/challenges/${made.id}` } });
    expect((await nudgesOf(kemi, "challenge_received"))[0]).toMatchObject({ refType: "challenge", refId: made.id, body: "Beat this" });
  });

  it("refuses a run still going, from another day, a challenge run, or someone else's", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const going = (await call(ada, "POST", "/climb/runs")).json();
    const refused = (runId: string, who = ada) => call(who, "POST", "/challenges", { runId, invitees: [kemi.id] });
    expect((await refused(going.run.id)).json()).toMatchObject({ error: "challenge_run_not_allowed", details: { reason: "not_ended" } });
    const done = await play(ada, going.run.id, false);
    expect((await refused(done.id, kemi)).statusCode).toBe(404);
    await db.update(climbRuns).set({ day: "2020-01-01" }).where(eq(climbRuns.id, done.id));
    expect((await refused(done.id)).json().details).toEqual({ reason: "not_today" });

    const today = await ownRun(ada);
    const c = await challenge(ada, today.id, [kemi]);
    const theirs = (await call(kemi, "POST", `/challenges/${c.id}/play`)).json();
    await play(kemi, theirs.run.id, false);
    expect((await refused(theirs.run.id, kemi)).json().details).toEqual({ reason: "challenge_run" });
  });

  it("refuses anyone who can't be challenged, and an expiry outside the admin's range", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const blocker = await person("blocker");
    const owner = await person("owner");
    const brand = await makeBrand(owner);
    const guest = await person("guest", { isGuest: true });
    const run = await ownRun(ada);
    expect((await call(blocker, "POST", `/users/${ada.id}/block`)).statusCode).toBe(200);
    for (const who of [blocker, brand, guest, ada]) {
      expect((await call(ada, "POST", "/challenges", { runId: run.id, invitees: [kemi.id, who.id] })).json()).toMatchObject({ error: "cannot_challenge", details: { userId: who.id } });
    }
    expect((await call(ada, "POST", "/challenges", { runId: run.id, invitees: [kemi.id], inviteExpiresInMinutes: 59 })).json())
      .toMatchObject({ error: "challenge_out_of_range", details: { field: "inviteExpiresInMinutes", min: 60, max: 2880 } });
    expect(await db.select().from(runChallenges).where(eq(runChallenges.sourceRunId, run.id))).toEqual([]);
  });
});

describe("playing a challenge", () => {
  it("plays the same rounds once; scores hidden until played; then the feed, the head-to-head and the challenger's nudge", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const source = await ownRun(ada); // missed at stage 1: no points
    const c = await challenge(ada, source.id, [kemi]);
    const before = (await db.select().from(users).where(eq(users.id, kemi.id)))[0];

    const started = await call(kemi, "POST", `/challenges/${c.id}/play`);
    expect(started.statusCode, started.body).toBe(201);
    const runId = started.json().run.id;
    const [first] = await db.select().from(climbRounds).where(eq(climbRounds.runId, runId));
    const [fixed] = await db.select().from(runChallengeRounds).where(and(eq(runChallengeRounds.challengeId, c.id), eq(runChallengeRounds.stageIdx, 0), eq(runChallengeRounds.roundIdx, 0)));
    expect(first).toMatchObject({ gameType: fixed.gameType, payload: fixed.payload });
    expect(await card(kemi, c.id)).toMatchObject({ state: "accepted", challengerResult: null, you: { answer: "accepted", canPlay: false, runId } });
    expect((await card(ada, c.id)).invitees[0]).toMatchObject({ answer: "accepted", result: null });
    expect((await call(kemi, "POST", `/challenges/${c.id}/play`)).json()).toMatchObject({ error: "challenge_answered", details: { answer: "played" } });

    const ended = await play(kemi, runId, true);
    expect(ended).toMatchObject({ stagesCleared: 1 });
    expect(await card(kemi, c.id)).toMatchObject({
      state: "finished", challengerResult: { stagesCleared: 0, points: 0 },
      invitees: [expect.objectContaining({ answer: "finished", result: expect.objectContaining({ stagesCleared: 1, points: ended.points }) })],
    });
    expect((await card(ada, c.id)).state).toBe("finished");

    // Never the Climb's: no day, week, streak or best for the run.
    expect(await db.select().from(climbDays).where(eq(climbDays.userId, kemi.id))).toEqual([]);
    expect(await db.select().from(climbWeeks).where(eq(climbWeeks.userId, kemi.id))).toEqual([]);
    const after = (await db.select().from(users).where(eq(users.id, kemi.id)))[0];
    expect([after.streakDays, after.lastPlayedOn]).toEqual([before.streakDays, before.lastPlayedOn]);
    const everyone = (await call(kemi, "GET", "/climb/leaderboard?board=everyone")).json();
    expect(everyone.me?.points ?? 0).toBe(0);
    const profile = (await call(ada, "GET", `/users/${kemi.handle}`)).json();
    expect(profile.climb).toMatchObject({ bestRunPoints: 0, bestStagesCleared: 0 });
    // ...but the head-to-head and the feed count it.
    expect(profile.headToHead).toEqual({ me: 0, them: 1, played: 1 });
    expect((await call(kemi, "GET", `/users/${ada.handle}`)).json().headToHead).toEqual({ me: 1, them: 0, played: 1 });
    const [event] = await db.select().from(feedEvents).where(and(eq(feedEvents.userId, kemi.id), eq(feedEvents.kind, "challenge_played")));
    expect(event.data).toEqual({ challengeId: c.id, challengerHandle: ada.handle, challengerName: ada.displayName, outcome: "won" });
    // kemi's challenge_received, and ada hears kemi played (challenge_finished, never the score).
    const about = await db.select().from(nudges).where(and(eq(nudges.refType, "challenge"), eq(nudges.refId, c.id)));
    expect(about.map((x) => [x.userId, x.kind]).sort()).toEqual([[ada.id, "challenge_finished"], [kemi.id, "challenge_received"]].sort());
  });

  it("the challenger hears when someone finishes: one pending challenge_finished, a second player merged into it", async () => {
    const ada = await person("ada", { displayName: "Ada" });
    const kemi = await person("kemi", { displayName: "Kemi" });
    const bola = await person("bola", { displayName: "Bola" });
    const c = await challenge(ada, (await ownRun(ada)).id, [kemi, bola]);
    expect(await nudgesOf(ada, "challenge_finished")).toEqual([]); // nothing until someone has played
    await play(kemi, (await call(kemi, "POST", `/challenges/${c.id}/play`)).json().run.id, false);
    const [one] = await nudgesOf(ada, "challenge_finished");
    expect(one).toMatchObject({ status: "pending", refType: "challenge", refId: c.id, batchKey: `challenge_finished:${c.id}`, title: "Kemi played your challenge" });
    expect(`${one.title} ${one.body}`).not.toMatch(/\d+ ?(points|pts)/); // never the score
    await play(bola, (await call(bola, "POST", `/challenges/${c.id}/play`)).json().run.id, false);
    const rows = await nudgesOf(ada, "challenge_finished");
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(one.id);
    expect(rows[0].actors.map((x) => x.id).sort()).toEqual([kemi.id, bola.id].sort());
    expect(rows[0].title).toMatch(/Kemi|Bola/);
    expect(rows[0].title).toContain("and");
  });

  it("equal points: the quicker run wins", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const source = await ownRun(ada);
    const c = await challenge(ada, source.id, [kemi]);
    const runId = (await call(kemi, "POST", `/challenges/${c.id}/play`)).json().run.id;
    await play(kemi, runId, false);
    // Both missed stage 1 with no points: make Kemi's run the quicker one.
    const [k] = await db.select().from(climbRuns).where(eq(climbRuns.id, runId));
    await db.update(climbRuns).set({ endedAt: new Date(k.startedAt.getTime() + 1) }).where(eq(climbRuns.id, runId));
    await db.update(climbRuns).set({ endedAt: new Date(Date.parse(source.startedAt) + 60_000) }).where(eq(climbRuns.id, source.id));
    expect((await call(kemi, "GET", `/users/${ada.handle}`)).json().headToHead).toEqual({ me: 1, them: 0, played: 1 });
  });

  it("a new run of their own ends a challenge run in progress, which then counts as finished", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const c = await challenge(ada, (await ownRun(ada)).id, [kemi]);
    const runId = (await call(kemi, "POST", `/challenges/${c.id}/play`)).json().run.id;
    expect((await call(kemi, "POST", "/climb/runs")).statusCode).toBe(201);
    expect((await db.select().from(climbRuns).where(eq(climbRuns.id, runId)))[0].status).toBe("abandoned");
    expect((await card(kemi, c.id)).state).toBe("finished");
  });

  it("an invite past its expiry can't be played or declined, reads expired, and the worker records it", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const c = await challenge(ada, (await ownRun(ada)).id, [kemi]);
    await db.update(runChallenges).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(runChallenges.id, c.id));
    expect((await call(kemi, "POST", `/challenges/${c.id}/play`)).json().error).toBe("challenge_expired");
    expect((await call(kemi, "POST", `/challenges/${c.id}/decline`)).json().error).toBe("challenge_expired");
    expect((await card(kemi, c.id)).state).toBe("expired");
    expect((await card(ada, c.id)).state).toBe("expired");
    expect(await expireChallengeInvites(c.id)).toBe(1);
    expect(await expireChallengeInvites(c.id)).toBe(0);
    expect((await db.select().from(runChallengeInvitees).where(eq(runChallengeInvitees.challengeId, c.id)))[0].expiredAt).toBeInstanceOf(Date);
  });
});

describe("a replay is identical round for round", () => {
  /** One stage per game type, one round each: a run that clears them all plays every type once. */
  const everyType: ClimbLadderInput = {
    enabledTypes: [...CLIMB_GAME_TYPES],
    stages: CLIMB_GAME_TYPES.map((type) => ({ types: [type], rounds: 1, toClear: 1, seconds: 30, points: 10, settings: {} })),
  };

  it("for every game type: the challenger's own rounds as played, and the ones they never reached, the same for everyone", async () => {
    const admin = await person("admin", { adminRole: "admin" });
    const before = (await call(admin, "GET", "/admin/climb/ladder")).json();
    expect((await call(admin, "PUT", "/admin/climb/ladder", { ladder: everyType })).statusCode).toBe(200);
    try {
      const ada = await person("ada");
      const bola = await person("bola");
      const [kemi, tolu] = [await person("kemi"), await person("tolu")];
      // Ada clears every stage: her rounds are the whole challenge.
      const full = await playAllRight(ada, (await call(ada, "POST", "/climb/runs")).json().run.id);
      expect(full.stagesCleared).toBe(CLIMB_GAME_TYPES.length);
      const c1 = await challenge(ada, full.id, [kemi]);
      const kemiRun = await playAllRight(kemi, (await call(kemi, "POST", `/challenges/${c1.id}/play`)).json().run.id);
      expect(kemiRun.stagesCleared).toBe(CLIMB_GAME_TYPES.length);
      const adaRounds = await roundsOf(full.id);
      expect(adaRounds.map((r) => r.gameType)).toEqual([...CLIMB_GAME_TYPES]);
      expect(await roundsOf(kemiRun.id)).toEqual(adaRounds);

      // Bola misses stage 1: every later round is made for the challenge, and both invitees get the same ones.
      const short = await play(bola, (await call(bola, "POST", "/climb/runs")).json().run.id, false);
      const c2 = await challenge(bola, short.id, [kemi, tolu]);
      const runs = [];
      for (const u of [kemi, tolu]) runs.push(await playAllRight(u, (await call(u, "POST", `/challenges/${c2.id}/play`)).json().run.id));
      const [k, t] = [await roundsOf(runs[0].id), await roundsOf(runs[1].id)];
      expect(k.map((r) => r.gameType)).toEqual([...CLIMB_GAME_TYPES]);
      expect(t).toEqual(k);
      expect(k[0]).toEqual((await roundsOf(short.id))[0]);
      const fixed = await db.select().from(runChallengeRounds).where(eq(runChallengeRounds.challengeId, c2.id)).orderBy(asc(runChallengeRounds.stageIdx));
      expect(fixed.map((r) => ({ stageIdx: r.stageIdx, gameType: r.gameType, payload: r.payload }))).toEqual(k);
    } finally {
      await call(admin, "PUT", "/admin/climb/ladder", { ladder: before.ladder });
    }
  });
});

describe("the console", () => {
  it("lists challenges newest first with every answer and score, admins only", async () => {
    const admin = await person("admin", { adminRole: "admin" });
    const ada = await person("ada");
    const kemi = await person("kemi");
    const c = await challenge(ada, (await ownRun(ada)).id, [kemi]);
    expect((await call(ada, "GET", "/admin/challenges")).statusCode).toBe(403);
    const page = (await call(admin, "GET", "/admin/challenges?limit=5")).json();
    expect(page.challenges[0]).toMatchObject({ id: c.id, state: "pending", challenger: { id: ada.id }, challengerResult: { points: 0 }, invitees: [{ person: { id: kemi.id }, answer: "pending", result: null }] });
  });
});

describe("declining", () => {
  it("writes Not this time on the card, replays a repeat, and closes the door to playing", async () => {
    const ada = await person("ada");
    const kemi = await person("kemi");
    const tolu = await person("tolu");
    const c = await challenge(ada, (await ownRun(ada)).id, [kemi, tolu]);
    const out = await call(kemi, "POST", `/challenges/${c.id}/decline`);
    expect(out.json()).toMatchObject({ replayed: false, card: { state: "declined" } });
    expect((await call(kemi, "POST", `/challenges/${c.id}/decline`)).json().replayed).toBe(true);
    expect((await call(kemi, "POST", `/challenges/${c.id}/play`)).json()).toMatchObject({ error: "challenge_answered", details: { answer: "declined" } });
    const lines = await db.select().from(chatMessages).where(and(eq(chatMessages.cardChallengeId, c.id), eq(chatMessages.userId, kemi.id)));
    expect(lines.map((l) => l.text)).toEqual(["Not this time"]);
    expect((await card(ada, c.id)).state).toBe("pending"); // tolu can still play
    expect((await call(await person("zee"), "GET", `/challenges/${c.id}`)).statusCode).toBe(404);
  });
});

describe("the admin config", () => {
  it("is read and changed with a reason, logged, and the new range applies", async () => {
    const admin = await person("admin", { adminRole: "admin" });
    const ada = await person("ada");
    const kemi = await person("kemi");
    const before = await getChallengeConfig();
    expect(before).toEqual(DEFAULT_CHALLENGE_CONFIG);
    try {
      const narrower = { inviteExpiryMinutes: { min: 30, max: 90, default: 60 } };
      expect((await call(admin, "PUT", "/admin/challenges/config", { config: narrower, reason: "shorter dares" })).json()).toEqual(narrower);
      expect((await call(ada, "GET", "/challenges/config")).json()).toEqual(narrower);
      const run = await ownRun(ada);
      expect((await call(ada, "POST", "/challenges", { runId: run.id, invitees: [kemi.id], inviteExpiresInMinutes: 120 })).json().error).toBe("challenge_out_of_range");
      const c = await challenge(ada, run.id, [kemi]);
      const [row] = await db.select().from(runChallenges).where(eq(runChallenges.id, c.id));
      expect(Math.round((row.expiresAt.getTime() - row.createdAt.getTime()) / 60_000)).toBe(60);
      const [logged] = await db.select().from(adminActions).where(and(eq(adminActions.adminUserId, admin.id), eq(adminActions.action, "config.challenges")));
      expect(logged).toMatchObject({ reason: "shorter dares", after: narrower });
    } finally {
      await call(admin, "PUT", "/admin/challenges/config", { config: before, reason: "put back" });
    }
  });
});
