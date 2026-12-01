import type { FastifyInstance } from "fastify";
import { partyQuestionSchema, partyQuestionsResponseSchema, reorderQuestionsSchema } from "@contestly/shared";
import { requireUser, uuidParam } from "../auth.js";
import { addPartyQuestion, editPartyQuestion, listPartyQuestions, removePartyQuestion, reorderPartyQuestions } from "../partyQuestions.js";

/** A party's own questions (ADR 0020), for the host's team while the party is open. The logic lives in partyQuestions.ts. */
export async function questionsRoutes(app: FastifyInstance) {
  /** The set with its right answers. Reading it means you can't play this party. */
  app.get("/parties/:id/questions", async (req) => partyQuestionsResponseSchema.parse({ questions: await listPartyQuestions(uuidParam(req), requireUser(req)) }));
  app.post("/parties/:id/questions", async (req, reply) => reply.code(201).send(await addPartyQuestion(uuidParam(req), requireUser(req), partyQuestionSchema.parse(req.body))));
  app.put("/parties/:id/questions/order", async (req, reply) => {
    await reorderPartyQuestions(uuidParam(req), requireUser(req), reorderQuestionsSchema.parse(req.body).ids);
    return reply.code(204).send();
  });
  app.put("/parties/:id/questions/:qid", async (req, reply) => {
    await editPartyQuestion(uuidParam(req), uuidParam(req, "qid"), requireUser(req), partyQuestionSchema.parse(req.body));
    return reply.code(204).send();
  });
  app.delete("/parties/:id/questions/:qid", async (req, reply) => {
    await removePartyQuestion(uuidParam(req), uuidParam(req, "qid"), requireUser(req));
    return reply.code(204).send();
  });
}
