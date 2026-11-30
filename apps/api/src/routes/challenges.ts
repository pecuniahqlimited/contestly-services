/**
 * Climb challenges (ADR 0019 as amended by ADR 0020 decision 13): make one from a run you played today, read the
 * card, play it (one go, before it expires) or decline. The challenge run itself is played through /climb/runs/:id.
 * The admin's expiry range is GET/PUT /admin/challenges/config.
 */
import type { FastifyInstance } from "fastify";
import { declineChallenge, getChallengeConfig, recordAdminAction, db, setChallengeConfig } from "@contestly/db";
import { adminChallengeConfigUpdateSchema, adminChallengesPageSchema, adminChallengesQuerySchema, challengeConfigSchema, challengeDeclineSchema, createChallengeSchema } from "@contestly/shared";
import { requireAdmin, requireUser, uuidParam } from "../auth.js";
import { publishLine } from "../chats.js";
import { adminChallenges, challengeCard, createChallenge } from "../climb/runChallenges.js";
import { startChallengeRun } from "../climb/runs.js";

export async function challengesRoutes(app: FastifyInstance) {
  /** The expiry range and default, for the app's picker. */
  app.get("/challenges/config", async (req) => {
    requireUser(req);
    return challengeConfigSchema.parse(await getChallengeConfig());
  });

  /** Dare people to beat one of your runs from today. The card, from your side. */
  app.post("/challenges", async (req, reply) => reply.code(201).send(await createChallenge(requireUser(req), createChallengeSchema.parse(req.body), req.log)));

  /** The card, from the viewer's side: the challenger or anyone it asked. */
  app.get("/challenges/:id", async (req) => challengeCard(uuidParam(req), requireUser(req)));

  /** Play it: the invitee's one go at the same run. The run state, as POST /climb/runs gives it. */
  app.post("/challenges/:id/play", async (req, reply) => reply.code(201).send(await startChallengeRun(requireUser(req), uuidParam(req), req.log)));

  /** Decline: "Not this time" on the card. A repeat is replayed. */
  app.post("/challenges/:id/decline", async (req) => {
    const me = requireUser(req);
    const id = uuidParam(req);
    const out = await declineChallenge(id, me);
    if (out.line) await publishLine(out.line);
    return challengeDeclineSchema.parse({ replayed: out.replayed, card: await challengeCard(id, me) });
  });

  /** The console's Challenges page: every challenge, newest first, with each answer and every score. */
  app.get("/admin/challenges", async (req) => {
    requireAdmin(req);
    return adminChallengesPageSchema.parse(await adminChallenges(adminChallengesQuerySchema.parse(req.query ?? {})));
  });

  app.get("/admin/challenges/config", async (req) => {
    requireAdmin(req);
    return challengeConfigSchema.parse(await getChallengeConfig());
  });

  /** The invite expiry range and default. Logged with the reason. */
  app.put("/admin/challenges/config", async (req) => {
    const admin = requireAdmin(req);
    const { config, reason } = adminChallengeConfigUpdateSchema.parse(req.body);
    return db.transaction(async (tx) => {
      const before = await getChallengeConfig(tx);
      const after = await setChallengeConfig(config, tx);
      await recordAdminAction(tx, { adminUserId: admin.id, action: "config.challenges", targetType: "config", targetId: "challenges", reason, before, after });
      return after;
    });
  });
}
