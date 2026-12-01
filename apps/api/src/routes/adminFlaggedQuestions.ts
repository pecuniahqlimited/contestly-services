import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, max } from "drizzle-orm";
import { db, moderationItems, parties, partyQuestionEvents, partyQuestions, publicHosts } from "@contestly/db";
import { payloadSchemas } from "@contestly/game";
import { adminFlaggedQuestionsQuerySchema, adminFlaggedQuestionsResponseSchema, partyQuestionFromPayload, type AdminFlaggedQuestion } from "@contestly/shared";
import { requireAdmin } from "../auth.js";

/**
 * Flagged questions (ADR 0020 §8), in place of the AI engine's question queue: what players flagged in their party,
 * read only. Acting on the host who wrote one is the moderation queue's (its party_question item).
 */
export async function adminFlaggedQuestionsRoutes(app: FastifyInstance) {
  app.get("/admin/questions/flagged", async (req) => {
    requireAdmin(req);
    const { view, limit } = adminFlaggedQuestionsQuerySchema.parse(req.query);
    const latest = await db.select({ questionId: partyQuestionEvents.questionId, at: max(partyQuestionEvents.createdAt) }).from(partyQuestionEvents)
      .where(eq(partyQuestionEvents.kind, "flag")).groupBy(partyQuestionEvents.questionId).orderBy(desc(max(partyQuestionEvents.createdAt))).limit(view === "voided" ? limit * 4 : limit);
    const ids = latest.map((l) => l.questionId);
    if (!ids.length) return adminFlaggedQuestionsResponseSchema.parse({ questions: [] });
    const [rows, events, items] = await Promise.all([
      db.select({ q: partyQuestions, p: parties }).from(partyQuestions).innerJoin(parties, eq(parties.id, partyQuestions.partyId)).where(inArray(partyQuestions.id, ids)),
      db.select().from(partyQuestionEvents).where(and(inArray(partyQuestionEvents.questionId, ids), inArray(partyQuestionEvents.kind, ["flag", "void"]))),
      db.select({ id: moderationItems.id, refId: moderationItems.refId }).from(moderationItems).where(and(eq(moderationItems.kind, "party_question"), inArray(moderationItems.refId, ids))),
    ]);
    const hosts = await publicHosts(rows.map((r) => r.p));
    const byId = new Map(rows.map((r) => [r.q.id, r]));
    const itemOf = new Map(items.map((i) => [i.refId, i.id]));
    const questions: AdminFlaggedQuestion[] = [];
    for (const { questionId, at } of latest) {
      const row = byId.get(questionId);
      if (!row) continue;
      const mine = events.filter((e) => e.questionId === questionId);
      const voidEvent = mine.find((e) => e.kind === "void");
      if (view === "voided" && !voidEvent) continue;
      const flags: Record<string, number> = {};
      for (const e of mine) if (e.kind === "flag" && e.reason) flags[e.reason] = (flags[e.reason] ?? 0) + 1;
      const payload = payloadSchemas[row.q.format].safeParse(row.q.payload);
      const written = payload.success ? partyQuestionFromPayload(row.q.format, payload.data, row.q.explanation) : null;
      const host = hosts.get(row.p.id)!;
      questions.push({
        id: questionId, party: { id: row.p.id, title: row.p.title, status: row.p.status }, host: { id: host.id, handle: host.handle, displayName: host.displayName, avatarEmoji: host.avatarEmoji, isVerified: host.isVerified }, idx: row.q.idx, status: row.q.status,
        format: row.q.format, written,
        question: written?.question ?? "", options: written?.format === "pick_one" ? written.options : [], correctIndex: written?.format === "pick_one" ? written.correctIndex : -1,
        explanation: row.q.explanation, flags, voided: voidEvent ? { at: voidEvent.createdAt.toISOString(), detail: voidEvent.detail } : null,
        lastFlaggedAt: new Date(at!).toISOString(), moderationItemId: itemOf.get(questionId) ?? null,
      });
      if (questions.length >= limit) break;
    }
    return adminFlaggedQuestionsResponseSchema.parse({ questions });
  });
}
