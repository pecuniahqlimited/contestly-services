/**
 * A party's own questions (ADR 0020): every one written by the host's team, pick-one, kept with the party (there is
 * no shared bank). The rows are party_questions in play order (idx 0…n-1), ready to play as soon as they're written:
 * the word list checked them at the edge, nothing else does. Anyone who has seen the set (the host's team reading it,
 * party_draft_views) can't play the party.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { partyQuestionPayload, type PartyQuestion } from "@contestly/shared";
import { db, type Tx } from "./client.js";
import { moderationItems, partyDraftViews, partyQuestionEvents, partyQuestions } from "./schema.js";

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

/** Why a party question is in the moderation queue (ADR 0020 §8). */
export type QuestionReviewCause = "inappropriate" | "voided";

/**
 * Put a party question in the moderation queue: a player flagged it inappropriate, or flags voided it. One item per
 * question (kind party_question), the host as its subject and the question as it was played as its snapshot; a second
 * cause reopens it and adds to `detail.causes`. Not a report: no reporters, no automatic hold.
 */
export async function queueQuestionForReview(conn: Conn, q: { questionId: string; partyId: string; hostUserId: string; cause: QuestionReviewCause; snapshot: unknown }) {
  const detail = { partyId: q.partyId, causes: [q.cause] };
  await conn.insert(moderationItems).values({ kind: "party_question", refId: q.questionId, userId: q.hostUserId, snapshot: q.snapshot, detail })
    .onConflictDoUpdate({
      target: [moderationItems.kind, moderationItems.refId],
      set: {
        status: "open",
        detail: sql`jsonb_set(coalesce(${moderationItems.detail}, '{}'::jsonb), '{causes}', (select coalesce(jsonb_agg(distinct c), '[]'::jsonb) from jsonb_array_elements_text(coalesce(${moderationItems.detail}->'causes', '[]'::jsonb) || ${JSON.stringify([q.cause])}::jsonb) c))`,
      },
    });
}
