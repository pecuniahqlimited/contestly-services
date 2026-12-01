/**
 * Climb challenges (ADR 0019 as amended by ADR 0020 decision 13): the challenge, its fixed rounds and who it
 * asked; the card line in each invitee's DM and its state from each viewer's side; declining; the expiry; what a
 * challenge run's end records (the feed, the challenger's nudge); and the meetings head-to-head counts. Free: no
 * money moves anywhere here. The API decides who may be challenged and builds the rounds (apps/api/src/climb); the
 * worker records invites still pending at the expiry.
 */
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  CHALLENGE_ANSWERED, CHALLENGE_DECLINED_LINE, CHALLENGE_EXPIRED, challengeAnswer, challengeCardPath, challengeOutcome, challengeState, maskProfanity,
  type ChallengeAnswer, type ChallengeResult, type ChallengeState, type ChatMessage, type DmPermission,
} from "@contestly/shared";
import { db, type Tx } from "./client.js";
import { climbRuns, runChallengeInvitees, runChallengeRounds, runChallenges, users, type ClimbRunRow, type RunChallenge, type RunChallengeInvitee, type User } from "./schema.js";
import { challengeCardLine, openDmIn, type ChatSender } from "./chat.js";
import { addFeedEvent } from "./social.js";
import { nudge } from "./nudges/record.js";

type Conn = Tx | typeof db;

const challengeError = (statusCode: number, code: string, details?: Record<string, unknown>) =>
  Object.assign(new Error(code), { statusCode, ...(details ? { details } : {}) });

export type ChallengeInviteeRow = RunChallengeInvitee & { run: ClimbRunRow | null };
export interface ChallengeRows { challenge: RunChallenge; invitees: ChallengeInviteeRow[] }

/** The challenge and who it asked, each with their challenge run if they've started it; null if there's none. */
export async function challengeRows(conn: Conn, challengeId: string): Promise<ChallengeRows | null> {
  const [challenge] = await conn.select().from(runChallenges).where(eq(runChallenges.id, challengeId));
  if (!challenge) return null;
  const rows = await conn.select({ i: runChallengeInvitees, run: climbRuns }).from(runChallengeInvitees)
    .leftJoin(climbRuns, eq(climbRuns.id, runChallengeInvitees.runId)).where(eq(runChallengeInvitees.challengeId, challengeId));
  return { challenge, invitees: rows.map((r) => ({ ...r.i, run: r.run })) };
}

/** An invitee's answer now: declined, accepted or finished (their run), or pending until the expiry, then expired. */
export const answerOf = (i: ChallengeInviteeRow, challenge: RunChallenge, now: Date): ChallengeAnswer =>
  challengeAnswer({ declined: !!i.declinedAt, expired: !!i.expiredAt, run: i.run ? { active: i.run.status === "active" } : null }, challenge.expiresAt, now);

/** The card's state from the viewer's side: an invitee's own answer, else the challenge's own. */
export function challengeStateFor({ challenge, invitees }: ChallengeRows, viewerId: string | undefined, now: Date): ChallengeState {
  const mine = invitees.find((i) => i.userId === viewerId);
  return mine ? answerOf(mine, challenge, now) : challengeState(invitees.map((i) => answerOf(i, challenge, now)));
}

/** A run's result: how far it got, its points, and how long it took (start to end; a run still going counts to now). */
export const runResult = (run: Pick<ClimbRunRow, "stagesCleared" | "points" | "startedAt" | "endedAt">, now = new Date()): ChallengeResult =>
  ({ stagesCleared: run.stagesCleared, points: run.points, timeMs: (run.endedAt ?? now).getTime() - run.startedAt.getTime() });

/** Challenge card lines as this viewer sees them: each carries its flag (which challenge, its state from their side, the card's path). */
export async function withChallengeFlags(conn: Conn, lines: ChatMessage[], viewerId: string | undefined, now = new Date()): Promise<ChatMessage[]> {
  const ids = [...new Set(lines.filter((l) => l.kind === "challenge_card" && l.challenge).map((l) => l.challenge!.id))];
  if (!ids.length) return lines;
  const states = new Map<string, ChallengeState>();
  for (const id of ids) {
    const rows = await challengeRows(conn, id);
    if (rows) states.set(id, challengeStateFor(rows, viewerId, now));
  }
  return lines.map((l) => {
    const state = l.kind === "challenge_card" && l.challenge ? states.get(l.challenge.id) : undefined;
    return state ? { ...l, challenge: { id: l.challenge!.id, state, cardUrl: challengeCardPath(l.challenge!.id) } } : l;
  });
}

export interface ChallengeInvitee { user: User; permission: Exclude<DmPermission, "refused"> }
export interface ChallengeRound { stageIdx: number; roundIdx: number; gameType: string; payload: unknown; seconds: number }
export interface NewChallenge {
  challenger: ChatSender;
  sourceRun: ClimbRunRow;
  seed: number;
  message: string | undefined;
  expiresAt: Date;
  rounds: ChallengeRound[];
  invitees: ChallengeInvitee[];
}

/**
 * In one transaction: the challenge, every round it can reach, and for each invitee their row, the card in their DM
 * (a request for a stranger, as any first message) and their challenge_received push. Returns the card lines to publish.
 */
export async function writeChallenge(tx: Tx, c: NewChallenge, now = new Date()): Promise<{ challenge: RunChallenge; lines: ChatMessage[] }> {
  const message = c.message ? maskProfanity(c.message) : null;
  const [challenge] = await tx.insert(runChallenges).values({
    challengerUserId: c.challenger.id, sourceRunId: c.sourceRun.id, ladderVersion: c.sourceRun.ladderVersion, seed: c.seed, message, expiresAt: c.expiresAt,
  }).returning();
  if (c.rounds.length) await tx.insert(runChallengeRounds).values(c.rounds.map((r) => ({ ...r, challengeId: challenge.id })));
  const lines: ChatMessage[] = [];
  for (const { user, permission } of c.invitees) {
    const { threadId } = await openDmIn(tx, c.challenger, user, permission);
    lines.push(await challengeCardLine(tx, threadId, challenge.id, c.challenger.id, message ?? `${c.challenger.displayName} challenged you to beat their Climb run`));
    await tx.insert(runChallengeInvitees).values({ challengeId: challenge.id, userId: user.id, threadId });
    await nudge(tx, {
      userId: user.id, kind: "challenge_received", ref: { type: "challenge", id: challenge.id }, dedupeKey: `challenge_received:${challenge.id}:${user.id}`,
      actor: { id: c.challenger.id, name: c.challenger.displayName },
      data: { challengeId: challenge.id, challengerName: c.challenger.displayName, challengerHandle: c.challenger.handle, ...(message ? { message } : {}) },
    }, now);
  }
  return { challenge, lines };
}

/** The round a challenge run plays at this stage and round (0-based), or null when the word list couldn't fill it. */
export async function challengeRound(conn: Conn, challengeId: string, stageIdx: number, roundIdx: number): Promise<ChallengeRound | null> {
  const [row] = await conn.select().from(runChallengeRounds)
    .where(and(eq(runChallengeRounds.challengeId, challengeId), eq(runChallengeRounds.stageIdx, stageIdx), eq(runChallengeRounds.roundIdx, roundIdx)));
  return row ?? null;
}

/**
 * Lock the challenge and check this invitee may answer now: asked, not declined, not started, before the expiry.
 * 404 when it isn't theirs; 409 challenge_answered or challenge_expired otherwise.
 */
export async function lockInvite(tx: Tx, challengeId: string, userId: string, now: Date): Promise<{ challenge: RunChallenge; invite: RunChallengeInvitee }> {
  const [challenge] = await tx.select().from(runChallenges).where(eq(runChallenges.id, challengeId)).for("update");
  const [invite] = challenge ? await tx.select().from(runChallengeInvitees)
    .where(and(eq(runChallengeInvitees.challengeId, challengeId), eq(runChallengeInvitees.userId, userId))) : [];
  if (!challenge || !invite) throw challengeError(404, "not_found");
  if (invite.declinedAt) throw challengeError(409, CHALLENGE_ANSWERED, { answer: "declined" });
  if (invite.runId) throw challengeError(409, CHALLENGE_ANSWERED, { answer: "played" });
  if (invite.expiredAt || now >= challenge.expiresAt) throw challengeError(409, CHALLENGE_EXPIRED);
  return { challenge, invite };
}

/** The invitee's challenge run started (their one go): inside the transaction that locked the invite. */
export async function setChallengeRun(tx: Tx, challengeId: string, userId: string, runId: string) {
  await tx.update(runChallengeInvitees).set({ runId }).where(and(eq(runChallengeInvitees.challengeId, challengeId), eq(runChallengeInvitees.userId, userId)));
}

/** Decline: "Not this time" on the card in their DM. A repeat is replayed; once played, or past the expiry, it's refused. */
export async function declineChallenge(challengeId: string, me: User, now = new Date()): Promise<{ replayed: boolean; line: ChatMessage | null }> {
  return db.transaction(async (tx) => {
    const [done] = await tx.select().from(runChallengeInvitees)
      .where(and(eq(runChallengeInvitees.challengeId, challengeId), eq(runChallengeInvitees.userId, me.id)));
    if (done?.declinedAt) return { replayed: true, line: null };
    const { invite } = await lockInvite(tx, challengeId, me.id, now);
    await tx.update(runChallengeInvitees).set({ declinedAt: now }).where(and(eq(runChallengeInvitees.challengeId, challengeId), eq(runChallengeInvitees.userId, me.id)));
    return { replayed: false, line: await challengeCardLine(tx, invite.threadId, challengeId, me.id, CHALLENGE_DECLINED_LINE) };
  });
}

/**
 * The expiry (the worker's challenge_expire job, delayed to it): invites still pending are recorded expired. Nothing
 * else changes, and a run already started plays on. Idempotent; early (before the expiry) it does nothing. How many.
 */
export async function expireChallengeInvites(challengeId: string, now = new Date()): Promise<number> {
  const [challenge] = await db.select().from(runChallenges).where(eq(runChallenges.id, challengeId));
  if (!challenge || now < challenge.expiresAt) return 0;
  const expired = await db.update(runChallengeInvitees).set({ expiredAt: now })
    .where(and(eq(runChallengeInvitees.challengeId, challengeId), isNull(runChallengeInvitees.declinedAt), isNull(runChallengeInvitees.runId), isNull(runChallengeInvitees.expiredAt)))
    .returning({ userId: runChallengeInvitees.userId });
  return expired.length;
}

/**
 * A challenge run ended (in the run's transaction): the player's feed says how it went (never the scores, so nobody
 * still to play that run learns them), and the challenger hears they played (challenge_finished, batched per
 * challenge, never the score). Nothing touches the Climb's points, days, streak or boards.
 */
export async function challengeRunEnded(tx: Tx, run: ClimbRunRow): Promise<void> {
  if (!run.runChallengeId) return;
  const [challenge] = await tx.select().from(runChallenges).where(eq(runChallenges.id, run.runChallengeId));
  const [[source], [challenger]] = await Promise.all([
    tx.select().from(climbRuns).where(eq(climbRuns.id, challenge.sourceRunId)),
    tx.select().from(users).where(eq(users.id, challenge.challengerUserId)),
  ]);
  const outcome = challengeOutcome(runResult(source), runResult(run));
  await addFeedEvent(tx, run.userId, "challenge_played", {
    challengeId: challenge.id, challengerHandle: challenger.handle, challengerName: challenger.displayName,
    outcome: outcome === "invitee" ? "won" : outcome === "challenger" ? "lost" : "tied",
  });
  const [player] = await tx.select({ id: users.id, name: users.displayName }).from(users).where(eq(users.id, run.userId));
  await nudge(tx, {
    userId: challenge.challengerUserId, kind: "challenge_finished", data: { challengeId: challenge.id },
    ref: { type: "challenge", id: challenge.id }, batchKey: `challenge_finished:${challenge.id}`, actor: player,
  });
}

/**
 * Every finished challenge between two people, either way round, as a pair of places (1 beats 2; a tie is 1 and 1),
 * for the head-to-head next to their party meetings. Declined and unplayed invites aren't meetings.
 */
export async function challengeMeetings(conn: Conn, meId: string, themId: string): Promise<{ myRank: number; theirRank: number }[]> {
  const played = alias(climbRuns, "played");
  const source = alias(climbRuns, "source");
  const rows = await conn.select({ challengerId: runChallenges.challengerUserId, source, played }).from(runChallengeInvitees)
    .innerJoin(runChallenges, eq(runChallenges.id, runChallengeInvitees.challengeId))
    .innerJoin(played, eq(played.id, runChallengeInvitees.runId))
    .innerJoin(source, eq(source.id, runChallenges.sourceRunId))
    .where(and(ne(played.status, "active"), or(
      and(eq(runChallenges.challengerUserId, meId), eq(runChallengeInvitees.userId, themId)),
      and(eq(runChallenges.challengerUserId, themId), eq(runChallengeInvitees.userId, meId)),
    )));
  return rows.map((r) => {
    const outcome = challengeOutcome(runResult(r.source), runResult(r.played));
    const challengerRank = outcome === "invitee" ? 2 : 1;
    const inviteeRank = outcome === "challenger" ? 2 : 1;
    return r.challengerId === meId ? { myRank: challengerRank, theirRank: inviteeRank } : { myRank: inviteeRank, theirRank: challengerRank };
  });
}
