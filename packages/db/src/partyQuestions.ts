/**
 * A party's own questions (ADR 0020): every one written by the host's team, pick-one, kept with the party (there is
 * no shared bank). The rows are party_questions in play order (idx 0…n-1), ready to play as soon as they're written:
 * the word list checked them at the edge, nothing else does. Anyone who has seen the set (the host's team reading it,
 * party_draft_views) can't play the party.
 */
import { and, asc, eq } from "drizzle-orm";
import { partyQuestionPayload, type PartyQuestion } from "@contestly/shared";
import { db, type Tx } from "./client.js";
import { partyDraftViews, partyQuestionEvents, partyQuestions } from "./schema.js";

type Conn = Tx | typeof db;

/** Write `qs` into the party's set from play-order position `fromIdx`, each logged as written ("author") by `authorId`. */
export async function insertPartyQuestions(tx: Tx, p: { id: string; questionSeconds: number }, qs: PartyQuestion[], fromIdx: number, authorId: string) {
  if (!qs.length) return [];
  const rows = await tx.insert(partyQuestions).values(qs.map((q, i) => ({
    partyId: p.id, idx: fromIdx + i, format: "pick_one" as const, payload: partyQuestionPayload(q), seconds: p.questionSeconds, explanation: q.explanation ?? null, status: "pending" as const,
  }))).returning();
  await tx.insert(partyQuestionEvents).values(rows.map((r) => ({ partyId: p.id, questionId: r.id, kind: "author" as const, userId: authorId })));
  return rows;
}

/** The party's play order, the right answers included: for the host's team only. */
export const partyQuestionRows = (conn: Conn, partyId: string) =>
  conn.select().from(partyQuestions).where(eq(partyQuestions.partyId, partyId)).orderBy(asc(partyQuestions.idx));

/** Record that `userId` has seen the party's set: from now on they can't play it. */
export const markSetSeen = (conn: Conn, partyId: string, userId: string) =>
  conn.insert(partyDraftViews).values({ partyId, userId }).onConflictDoNothing();

/** Whether `userId` has seen the party's set. */
export async function hasSeenSet(conn: Conn, partyId: string, userId: string): Promise<boolean> {
  const [row] = await conn.select({ userId: partyDraftViews.userId }).from(partyDraftViews).where(and(eq(partyDraftViews.partyId, partyId), eq(partyDraftViews.userId, userId)));
  return !!row;
}
