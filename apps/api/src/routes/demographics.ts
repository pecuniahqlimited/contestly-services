/**
 * Demographics (ADR 0018 §9). /me: the person's own answers (never a brand's: no act-as). /admin: one person's (a logged
 * view, and a change with a reason), the counts, and the config. Nothing here reaches any other response.
 */
import type { FastifyInstance } from "fastify";
import { adminSetDemographics, adminViewDemographics, db, demographicsInsights, getDemographicsConfig, myDemographics, recordAdminAction, saveMyDemographics, setDemographicsConfig } from "@contestly/db";
import {
  adminDemographicsConfigBodySchema, adminDemographicsPatchSchema, adminDemographicsSchema, demographicsInsightsSchema, demographicsPatchSchema, myDemographicsSchema,
} from "@contestly/shared/demographics";
import { requireAdmin, requireSession, uuidParam } from "../auth.js";

export async function demographicsRoutes(app: FastifyInstance) {
  // Asked in onboarding right after About you, before "Save your profile": a guest session answers too, and the answers
  // stay on the row when it becomes an account.
  app.get("/me/demographics", async (req) => myDemographicsSchema.parse(await myDemographics(requireSession(req))));

  /** Any of gender, dateOfBirth, state (null clears); `ask` when answering or skipping an ask. 409 date_of_birth_locked, 422 date_of_birth_invalid. */
  app.patch("/me/demographics", async (req) => {
    const me = requireSession(req);
    return myDemographicsSchema.parse(await saveMyDemographics(me.id, demographicsPatchSchema.parse(req.body ?? {})));
  });

  app.get("/admin/users/:id/demographics", async (req) => {
    const admin = requireAdmin(req);
    return adminDemographicsSchema.parse(await adminViewDemographics(admin.id, uuidParam(req)));
  });

  app.patch("/admin/users/:id/demographics", async (req) => {
    const admin = requireAdmin(req);
    const { reason, ...patch } = adminDemographicsPatchSchema.parse(req.body);
    return adminDemographicsSchema.parse(await adminSetDemographics(admin.id, uuidParam(req), patch, reason));
  });

  app.get("/admin/insights/demographics", async (req) => {
    requireAdmin(req);
    return demographicsInsightsSchema.parse(await demographicsInsights());
  });

  app.get("/admin/demographics-config", async (req) => {
    requireAdmin(req);
    return { config: await getDemographicsConfig() };
  });

  app.put("/admin/demographics-config", async (req) => {
    const admin = requireAdmin(req);
    const { config, reason } = adminDemographicsConfigBodySchema.parse(req.body);
    return db.transaction(async (tx) => {
      const before = await getDemographicsConfig(tx);
      const saved = await setDemographicsConfig(config, tx);
      await recordAdminAction(tx, { adminUserId: admin.id, action: "config.demographics", targetType: "config", targetId: "demographics", reason, before, after: saved });
      return { config: saved };
    });
  });
}
