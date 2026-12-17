/**
 * A party's own questions from the API's side (ADR 0020): written by the host at creation, then read, added to,
 * edited, deleted and reordered by the host's team while the party is open. Each change locks the party row; the
 * set always holds between MIN_PARTY_QUESTIONS and MAX_PARTY_QUESTIONS, in play order 0…n-1, and parties.question_count
 * follows it. Every word goes through the chat word list first (422 question_text_unsafe, naming the question by
 * index), none may still hold a template placeholder (422 placeholder_left, with the index and the placeholder), and nothing changes inside the leave lock or once Start now ran (409 party_starting). Reading the set marks the reader as having seen it, so they can't play the party; the host's team never can.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db, syncQuestionBank, hasSeenSet, insertPartyQuestions, isHostTeam, markSetSeen, parties, partyPlayers, partyQuestionEvents, partyQuestionRows, partyQuestions, type Party, type Tx, type User } from "@contestly/db";
import { payloadSchemas } from "@contestly/game";
import {
  MAX_PARTY_QUESTIONS, MIN_PARTY_QUESTIONS, QUESTION_TEXT_UNSAFE, firstUnsafeQuestion, partyQuestionFromPayload, partyQuestionPayload, type HostViewQuestion, type PartyQuestion,
} from "@contestly/shared";
import { PLACEHOLDER_LEFT, firstPlaceholderLeft } from "@contestly/shared/placeholders";
import { PARTY_STARTING, changesLocked } from "@contestly/shared/partyLock";
import { httpError } from "./httpError.js";

/**
 * Refused with the index of the first question the word list catches (0-based, `offset` added for a single one),
 * then of the first that still holds a template placeholder ([name]), with the placeholder.
 */
export function assertQuestionsClean(qs: PartyQuestion[], offset = 0) {
  const at = firstUnsafeQuestion(qs);
  if (at >= 0) throw httpError(422, QUESTION_TEXT_UNSAFE, { index: offset + at });
  const left = firstPlaceholderLeft(qs);
  if (left) throw httpError(422, PLACEHOLDER_LEFT, { index: offset + left.index, placeholder: left.placeholder });
}

/** At creation, in its transaction: the host's questions become the party's set. */
export const writePartyQuestions = (tx: Tx, p: Party, qs: PartyQuestion[], authorId: string) => insertPartyQuestions(tx, p, qs, 0, authorId);

/** The host's team, an open party, locked. */
async function lockForEditing(tx: Tx, partyId: string, user: User): Promise<Party> {
  const [p] = await tx.select().from(parties).where(eq(parties.id, partyId)).for("update");
  if (!p) throw httpError(404, "not_found");
  if (!(await isHostTeam(p, user.id))) throw httpError(403, "host_team_only");
  if (p.status !== "open") throw httpError(409, "party_not_open");
  // Players can't leave inside the lock or once Start now ran, so the set they joined for stays as it is.
  if (changesLocked(p)) throw httpError(409, PARTY_STARTING);
  return p;
}

const setCount = (tx: Tx, partyId: string, questionCount: number) => tx.update(parties).set({ questionCount }).where(eq(parties.id, partyId));

/** Put the rows in this order as idx 0…n-1. (party_id, idx) is unique, so they step aside onto negatives first. */
async function renumber(tx: Tx, ids: string[]) {
  for (const [i, id] of ids.entries()) await tx.update(partyQuestions).set({ idx: -1 - i }).where(eq(partyQuestions.id, id));
  for (const [i, id] of ids.entries()) await tx.update(partyQuestions).set({ idx: i }).where(eq(partyQuestions.id, id));
}

/** A row as the host wrote it. Every party question is a host-written format (HOST_WRITTEN_FORMATS); the payload is checked first. */
function view(r: typeof partyQuestions.$inferSelect): HostViewQuestion {
  const written = partyQuestionFromPayload(r.format, payloadSchemas[r.format].parse(r.payload), r.explanation);
  if (!written) throw new Error(`party question ${r.id} is ${r.format}, which hosts don't write`);
  return { ...written, id: r.id, idx: r.idx, status: r.status === "draft" ? "pending" : r.status };
}

/** The set, right answers included, for the host's team. Reading it bars the reader from playing (they never can anyway). */
export async function listPartyQuestions(partyId: string, user: User): Promise<HostViewQuestion[]> {
  const [p] = await db.select().from(parties).where(eq(parties.id, partyId));
  if (!p) throw httpError(404, "not_found");
  if (!(await isHostTeam(p, user.id))) throw httpError(403, "host_team_only");
  // Someone seated who joins the host's team later (a brand's new host) never sees what they're about to play.
  const [seated] = await db.select({ id: partyPlayers.id }).from(partyPlayers).where(and(eq(partyPlayers.partyId, partyId), eq(partyPlayers.userId, user.id)));
  if (seated) throw httpError(409, "you_are_playing_this_party");
  await markSetSeen(db, partyId, user.id);
  return (await partyQuestionRows(db, partyId)).map(view);
}

/** Add one at the end of the play order. */
export async function addPartyQuestion(partyId: string, user: User, q: PartyQuestion) {
  return db.transaction(async (tx) => {
    const p = await lockForEditing(tx, partyId, user);
    // Named by where it would go: the end of the play order.
    assertQuestionsClean([q], p.questionCount);
    if (p.questionCount + 1 > MAX_PARTY_QUESTIONS) throw httpError(409, "too_many_questions");
    const [row] = await insertPartyQuestions(tx, p, [q], p.questionCount, user.id);
    await setCount(tx, partyId, p.questionCount + 1);
    await markSetSeen(tx, partyId, user.id);
    await syncQuestionBank(tx, p);
    return { id: row.id, idx: row.idx };
  });
}

async function editableRow(tx: Tx, partyId: string, questionId: string) {
  const [row] = await tx.select().from(partyQuestions).where(and(eq(partyQuestions.id, questionId), eq(partyQuestions.partyId, partyId)));
  if (!row) throw httpError(404, "question_not_found");
  return row;
}

/** Rewrite one; logged with what it was. */
export async function editPartyQuestion(partyId: string, questionId: string, user: User, q: PartyQuestion) {
  const p0 = await db.select({ id: partyQuestions.id, idx: partyQuestions.idx }).from(partyQuestions).where(and(eq(partyQuestions.id, questionId), eq(partyQuestions.partyId, partyId)));
  assertQuestionsClean([q], p0[0]?.idx ?? 0);
  await db.transaction(async (tx) => {
    const p = await lockForEditing(tx, partyId, user);
    const row = await editableRow(tx, partyId, questionId);
    await tx.update(partyQuestions).set({ ...partyQuestionPayload(q), explanation: q.explanation ?? null }).where(eq(partyQuestions.id, row.id));
    await tx.insert(partyQuestionEvents).values({ partyId, questionId: row.id, kind: "edit", userId: user.id, detail: { before: { payload: row.payload, explanation: row.explanation } } });
    await markSetSeen(tx, partyId, user.id);
    await syncQuestionBank(tx, p);
  });
}

/** Delete one (never below the minimum); the rest close up. */
export async function removePartyQuestion(partyId: string, questionId: string, user: User) {
  await db.transaction(async (tx) => {
    const p = await lockForEditing(tx, partyId, user);
    const row = await editableRow(tx, partyId, questionId);
    if (p.questionCount - 1 < MIN_PARTY_QUESTIONS) throw httpError(409, "too_few_questions");
    await tx.delete(partyQuestions).where(eq(partyQuestions.id, row.id));
    await renumber(tx, (await partyQuestionRows(tx, partyId)).map((r) => r.id));
    await setCount(tx, partyId, p.questionCount - 1);
    await syncQuestionBank(tx, p);
  });
}

/** A new play order: every question's id, each exactly once. */
export async function reorderPartyQuestions(partyId: string, user: User, ids: string[]) {
  await db.transaction(async (tx) => {
    await lockForEditing(tx, partyId, user);
    const current = await partyQuestionRows(tx, partyId);
    const same = ids.length === current.length && new Set(ids).size === ids.length && (await tx.select({ id: partyQuestions.id }).from(partyQuestions)
      .where(and(eq(partyQuestions.partyId, partyId), inArray(partyQuestions.id, ids)))).length === ids.length;
    if (!same) throw httpError(422, "order_must_list_every_question");
    await renumber(tx, ids);
  });
}

/** True when this user may not play the party: the host's team, or anyone who has seen its set (ADR 0020 §4). */
export async function barredFromPlaying(p: Party, userId: string): Promise<boolean> {
  return (await isHostTeam(p, userId)) || hasSeenSet(db, p.id, userId);
}
