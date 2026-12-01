import type { FastifyInstance } from "fastify";
import { partyTemplatesResponseSchema } from "@contestly/shared";
import { offeredTemplates } from "../partyTemplates.js";

/** Templates for the builder's Questions scene (ADR 0020). The logic is in partyTemplates.ts. */
export async function partyTemplatesRoutes(app: FastifyInstance) {
  /** The occasions the builder offers now, in order, each with its questions and suggested options. */
  app.get("/party-templates", { config: { actAs: "parties.host" } }, async () => partyTemplatesResponseSchema.parse(await offeredTemplates()));
}
