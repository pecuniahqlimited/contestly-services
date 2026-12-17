/**
 * A host's question bank and own templates (ADR 0021), under /me: the person's, or a brand's when acting as it with
 * `parties.host` (owner, admin, host; never a viewer, since both hold right answers). Nothing here is in any other view.
 */
import type { FastifyInstance } from "fastify";
import { deleteBankEntry, listQuestionBank } from "@contestly/db";
import { hostTemplateBodySchema, hostTemplateFromPartySchema, hostTemplatePatchSchema, questionBankQuerySchema } from "@contestly/shared/hostBank";
import { uuidParam } from "../auth.js";
import { actor } from "../acting.js";
import { httpError } from "../httpError.js";
import { deleteHostTemplate, editHostTemplate, listHostTemplates, saveHostTemplate, saveTemplateFromParty } from "../hostTemplates.js";

const asHost = { config: { actAs: "parties.host" as const } };

export async function hostBankRoutes(app: FastifyInstance) {
  app.get("/me/question-bank", asHost, async (req) => listQuestionBank((await actor(req)).as.id, questionBankQuerySchema.parse(req.query)));

  app.delete("/me/question-bank/:id", asHost, async (req, reply) => {
    const { as } = await actor(req);
    if (!(await deleteBankEntry(as.id, uuidParam(req)))) throw httpError(404, "not_found");
    return reply.code(204).send();
  });

  app.get("/me/templates", asHost, async (req) => listHostTemplates((await actor(req)).as.id));

  app.post("/me/templates", asHost, async (req, reply) => {
    const { as, person } = await actor(req);
    return reply.code(201).send(await saveHostTemplate(as, person, hostTemplateBodySchema.parse(req.body)));
  });

  app.post("/me/templates/from-party/:id", asHost, async (req, reply) => {
    const { as, person } = await actor(req);
    return reply.code(201).send(await saveTemplateFromParty(as, person, uuidParam(req), hostTemplateFromPartySchema.parse(req.body)));
  });

  app.patch("/me/templates/:id", asHost, async (req) => editHostTemplate((await actor(req)).as.id, uuidParam(req), hostTemplatePatchSchema.parse(req.body)));

  app.delete("/me/templates/:id", asHost, async (req, reply) => {
    await deleteHostTemplate((await actor(req)).as.id, uuidParam(req));
    return reply.code(204).send();
  });
}
