/**
 * Climb challenges in the API (ADR 0019 as amended by ADR 0020 decision 13): who can be challenged, making one from
 * a run played today (every round it can reach fixed up front), and the card each person sees. Playing one is
 * startChallengeRun in runs.ts; the rows, the card line and declining are in packages/db/src/runChallenges.ts.
 */
import { and, asc, desc, eq, inArray, isNull, lt, ne } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import { randomInt } from "node:crypto";
import {
  answerOf, challengeRows, climbRounds, climbRuns, db, dmPermissionBetween, getChallengeConfig, getSocialConfig, isBanned, ladderAt, liveUser, runChallenges, runResult,
  users, writeChallenge, type ChallengeInvitee, type ChallengeRound, type ChallengeRows, type ClimbRunRow, type Tx, type User,
} from "@contestly/db";
import { roundSeed, seeded } from "@contestly/game";
import { climbQueue } from "@contestly/queue";
import {
  CANNOT_CHALLENGE, CHALLENGE_OUT_OF_RANGE, CHALLENGE_RUN_NOT_ALLOWED, TOO_MANY_CHALLENGES, challengeRangeProblem, challengeState, lagosDay,
  type AdminChallengesPage, type ChallengeCard, type ChallengeMark, type ChallengeRefusal, type ChallengeableRunsResponse, type ChatMessage, type ClimbLadder,
  type CreateChallengeInput, type Person,
} from "@contestly/shared";
import { httpError } from "../httpError.js";
import { publishLine } from "../chats.js";
import { limit } from "../redis.js";
import { toPerson } from "../people.js";
import { makeRound } from "./runs.js";

const DAY_SECONDS = 86_400;
const MINUTE_MS = 60_000;
const MS_PER_SECOND = 1000;
/** Seeds fit postgres' integer. */
const SEED_RANGE = 2 ** 31;

const climbJobs = climbQueue();

/** Signed-up, live accounts by id (guests, system and deleted ones never). */
async function peopleById(ids: string[]): Promise<User[]> {
  if (!ids.length) return [];
  return db.select().from(users).where(and(inArray(users.id, ids), eq(users.isGuest, false), eq(users.isSystem, false), liveUser));
}

type Challengeable = { ok: true; invitee: ChallengeInvitee } | { ok: false; reason: ChallengeRefusal | null };

/**
 * May `me` challenge them: never a brand (brand), never a banned account, and the DM rule (blocks included) must let a
 * card through (cannot_message). The one rule POST /challenges and the for=challenge search marks both read.
 */
async function challengeable(me: User, them: User): Promise<Challengeable> {
  if (them.isBrand) return { ok: false, reason: "brand" };
  if (isBanned(them)) return { ok: false, reason: null };
  const permission = await dmPermissionBetween(db, me, them);
  return permission === "refused" ? { ok: false, reason: "cannot_message" } : { ok: true, invitee: { user: them, permission } };
}

/** Everyone asked can be challenged by `me`, or 403 cannot_challenge naming the first who can't (and why, when it's a reason the app words). */
async function inviteesFor(me: User, ids: string[]): Promise<ChallengeInvitee[]> {
  const found = new Map((await peopleById(ids)).map((u) => [u.id, u]));
  const out: ChallengeInvitee[] = [];
  for (const id of ids) {
    const them = found.get(id);
    const check: Challengeable = them && id !== me.id ? await challengeable(me, them) : { ok: false, reason: null };
    if (!check.ok) throw httpError(403, CANNOT_CHALLENGE, { userId: id, ...(check.reason ? { reason: check.reason } : {}) });
    out.push(check.invitee);
  }
  return out;
}

/** The for=challenge marks on search results, by id. */
export async function challengeMarks(me: User, ids: string[]): Promise<Map<string, ChallengeMark>> {
  const marks = await Promise.all((await peopleById(ids)).map(async (p): Promise<[string, ChallengeMark]> => {
    const check = await challengeable(me, p);
    return [p.id, check.ok ? { state: "can_challenge" } : { state: "refused", reason: check.reason ?? "cannot_message" }];
  }));
  return new Map(marks);
}

/**
 * GET /me/climb/runs/challengeable: my runs that could be a challenge now (sourceRun's rule): ended, from today (Lagos),
 * not challenge runs; newest first, with their score and time.
 */
export async function challengeableRuns(me: User, now = new Date()): Promise<ChallengeableRunsResponse> {
  const day = lagosDay(now);
  const runs = await db.select().from(climbRuns)
    .where(and(eq(climbRuns.userId, me.id), eq(climbRuns.day, day), ne(climbRuns.status, "active"), isNull(climbRuns.runChallengeId)))
    .orderBy(desc(climbRuns.endedAt));
  const stageCounts = new Map<number, number>();
  for (const v of new Set(runs.map((r) => r.ladderVersion))) stageCounts.set(v, (await ladderAt(v)).stages.length);
  return {
    day,
    runs: runs.map((r) => ({ id: r.id, ...runResult(r, now), stageCount: stageCounts.get(r.ladderVersion)!, endedAt: (r.endedAt ?? now).toISOString() })),
  };
}

/** The challenger's run, if it can be a challenge: theirs, over, played today (Lagos), and not itself a challenge run. */
async function sourceRun(me: User, runId: string, now: Date): Promise<ClimbRunRow> {
  const [run] = await db.select().from(climbRuns).where(and(eq(climbRuns.id, runId), eq(climbRuns.userId, me.id)));
  if (!run) throw httpError(404, "not_found");
  const refuse = (reason: string) => httpError(422, CHALLENGE_RUN_NOT_ALLOWED, { reason });
  if (run.runChallengeId) throw refuse("challenge_run");
  if (run.status === "active") throw refuse("not_ended");
  if (run.day !== lagosDay(now)) throw refuse("not_today");
  return run;
}

/**
 * Every round a challenge run can reach, by stage and round: the challenger's own rounds as they played them, and
 * the rest made now, each from its own seed (roundSeed) with the challenger's word history, so the invitees all play
 * the same thing. A place the word list can't fill is left out; a run that reaches it ends there.
 */
async function challengeRounds(tx: Tx, ladder: ClimbLadder, run: ClimbRunRow, seed: number, log: FastifyBaseLogger): Promise<ChallengeRound[]> {
  const played = await tx.select().from(climbRounds).where(eq(climbRounds.runId, run.id)).orderBy(asc(climbRounds.seq));
  const own = new Map<string, ChallengeRound>();
  const perStage = new Map<number, number>();
  for (const r of played) {
    const roundIdx = perStage.get(r.stageIdx) ?? 0;
    perStage.set(r.stageIdx, roundIdx + 1);
    const seconds = Math.round((r.closesAt.getTime() - r.opensAt.getTime()) / MS_PER_SECOND);
    own.set(`${r.stageIdx}:${roundIdx}`, { stageIdx: r.stageIdx, roundIdx, gameType: r.gameType, payload: r.payload, seconds });
  }
  const rounds: ChallengeRound[] = [];
  for (let stageIdx = 0; stageIdx < ladder.stages.length; stageIdx++) {
    for (let roundIdx = 0; roundIdx < ladder.stages[stageIdx].rounds; roundIdx++) {
      const made = own.get(`${stageIdx}:${roundIdx}`) ?? await makeRound(tx, ladder, stageIdx, roundIdx, run.userId, seeded(roundSeed(seed, stageIdx, roundIdx)), log);
      if (made) rounds.push(made);
    }
  }
  return rounds;
}

/**
 * POST /challenges: dare people to beat a run you played today. Checks the run, the expiry against the admin's range,
 * that everyone asked can be challenged, and the day's send limit; then the challenge, its rounds and the cards in
 * their DMs in one transaction. The card from the challenger's side.
 */
export async function createChallenge(me: User, input: CreateChallengeInput, log: FastifyBaseLogger, now = new Date()): Promise<ChallengeCard> {
  if (me.isGuest) throw httpError(403, CANNOT_CHALLENGE, { userId: me.id });
  const run = await sourceRun(me, input.runId, now);
  const cfg = await getChallengeConfig();
  const minutes = input.inviteExpiresInMinutes ?? cfg.inviteExpiryMinutes.default;
  const problem = challengeRangeProblem(minutes, cfg);
  if (problem) throw httpError(422, CHALLENGE_OUT_OF_RANGE, problem);
  const invitees = await inviteesFor(me, input.invitees);
  const { challengesPerDay } = await getSocialConfig();
  await limit("challenge", `${me.id}:${lagosDay(now)}`, challengesPerDay, DAY_SECONDS, TOO_MANY_CHALLENGES);
  const ladder = await ladderAt(run.ladderVersion);
  const seed = randomInt(SEED_RANGE);
  const expiresAt = new Date(now.getTime() + minutes * MINUTE_MS);
  let lines: ChatMessage[] = [];
  const id = await db.transaction(async (tx) => {
    const rounds = await challengeRounds(tx, ladder, run, seed, log);
    const out = await writeChallenge(tx, { challenger: me, sourceRun: run, seed, message: input.message, expiresAt, rounds, invitees }, now);
    lines = out.lines;
    return out.challenge.id;
  });
  for (const line of lines) await publishLine(line);
  // The worker records whoever is still pending at the expiry (a read past it says expired either way).
  await climbJobs.add("challenge_expire", { kind: "challenge_expire", challengeId: id }, { delay: Math.max(0, expiresAt.getTime() - Date.now()), jobId: `challenge-expire-${id}` });
  return challengeCard(id, me, now);
}

/**
 * GET /challenges/:id from the viewer's side: the challenger and everyone asked; 404 for anyone else. Scores show
 * only once the viewer has played (the challenger always has).
 */
export async function challengeCard(challengeId: string, viewer: User, now = new Date()): Promise<ChallengeCard> {
  const rows = await challengeRows(db, challengeId);
  if (!rows) throw httpError(404, "not_found");
  const { challenge, invitees } = rows;
  const mine = invitees.find((i) => i.userId === viewer.id);
  if (!mine && challenge.challengerUserId !== viewer.id) throw httpError(404, "not_found");
  const [[source], people] = await Promise.all([
    db.select().from(climbRuns).where(eq(climbRuns.id, challenge.sourceRunId)),
    db.select().from(users).where(inArray(users.id, [challenge.challengerUserId, ...invitees.map((i) => i.userId)])),
  ]);
  const personOf = new Map(people.map((u) => [u.id, toPerson(u)]));
  const myAnswer = mine ? answerOf(mine, challenge, now) : null;
  const seesScores = !mine || myAnswer === "finished";
  const ladder = await ladderAt(challenge.ladderVersion);
  const { state, invitees: answered } = withAnswers(rows, personOf, seesScores, now);
  return {
    id: challenge.id, message: challenge.message, challenger: personOf.get(challenge.challengerUserId)!, stageCount: ladder.stages.length,
    challengerResult: seesScores ? runResult(source) : null,
    state: myAnswer ?? state, now: now.toISOString(), expiresAt: challenge.expiresAt.toISOString(), invitees: answered,
    you: { role: mine ? "invitee" : "challenger", answer: myAnswer, canPlay: myAnswer === "pending", runId: mine?.runId ?? null },
  };
}

/** Each invitee's answer, and their result once finished when `withScores`; the challenge's own state. */
function withAnswers({ challenge, invitees }: ChallengeRows, personOf: Map<string, Person>, withScores: boolean, now: Date) {
  const answers = invitees.map((i) => answerOf(i, challenge, now));
  return {
    state: challengeState(answers),
    invitees: invitees.map((i, n) => ({
      person: personOf.get(i.userId)!, answer: answers[n],
      result: withScores && answers[n] === "finished" && i.run ? runResult(i.run) : null,
    })),
  };
}

/** GET /admin/challenges: the console's list, newest first, every score shown. */
export async function adminChallenges(opts: { before?: string; limit: number }, now = new Date()): Promise<AdminChallengesPage> {
  const [cursor] = opts.before ? await db.select({ createdAt: runChallenges.createdAt }).from(runChallenges).where(eq(runChallenges.id, opts.before)) : [];
  const page = await db.select({ id: runChallenges.id }).from(runChallenges).where(cursor ? lt(runChallenges.createdAt, cursor.createdAt) : undefined)
    .orderBy(desc(runChallenges.createdAt)).limit(opts.limit + 1);
  const shown = page.slice(0, opts.limit);
  const challenges = [];
  for (const { id } of shown) {
    const rows = (await challengeRows(db, id))!;
    const [[source], people] = await Promise.all([
      db.select().from(climbRuns).where(eq(climbRuns.id, rows.challenge.sourceRunId)),
      db.select().from(users).where(inArray(users.id, [rows.challenge.challengerUserId, ...rows.invitees.map((i) => i.userId)])),
    ]);
    const personOf = new Map(people.map((u) => [u.id, toPerson(u)]));
    const { state, invitees } = withAnswers(rows, personOf, true, now);
    challenges.push({
      id, challenger: personOf.get(rows.challenge.challengerUserId)!, challengerResult: runResult(source), state,
      createdAt: rows.challenge.createdAt.toISOString(), expiresAt: rows.challenge.expiresAt.toISOString(), invitees,
    });
  }
  return { challenges, before: page.length > opts.limit ? shown.at(-1)!.id : null };
}
