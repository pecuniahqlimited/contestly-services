/**
 * Admin roles, the Contestly team and Contestly's prize limits (decided 19 Dec 2026): super admins only, every
 * change logged with its reason. Anyone with a role reads the admins list and Contestly's prize spend.
 */
import type { FastifyInstance } from "fastify";
import {
  db, contestlyTeam, getOfficialPrizesConfig, listAdmins, officialPrizesView, recordAdminAction, setAdminRole, setContestlyTeam, setOfficialPrizesConfig,
} from "@contestly/db";
import {
  adminOfficialPrizesBodySchema, adminOfficialPrizesViewSchema, adminRoleBodySchema, adminRoleViewSchema, adminsListSchema, contestlyTeamBodySchema,
  contestlyTeamChangeSchema, contestlyTeamSchema, type AdminOfficialPrizesView, type AdminsList, type ContestlyTeam,
} from "@contestly/shared/adminRoles";
import { requireAdmin, requireSuperAdmin, uuidParam } from "../auth.js";

export async function adminRolesRoutes(app: FastifyInstance) {
  app.get("/admin/admins", async (req): Promise<AdminsList> => {
    requireAdmin(req);
    return adminsListSchema.parse(await listAdmins());
  });

  /** Grant, change or (null) remove a role. */
  app.put("/admin/users/:id/role", async (req) => {
    const me = requireSuperAdmin(req);
    const userId = uuidParam(req);
    const { role, reason } = adminRoleBodySchema.parse(req.body);
    return adminRoleViewSchema.parse({ userId, role: await setAdminRole(me.id, userId, role, reason) });
  });

  app.get("/admin/brands/contestly/team", async (req): Promise<ContestlyTeam> => {
    requireAdmin(req);
    return contestlyTeamSchema.parse({ team: await contestlyTeam() });
  });

  app.put("/admin/brands/contestly/team/:userId", async (req) => {
    const me = requireSuperAdmin(req);
    const userId = uuidParam(req, "userId");
    const { action, reason } = contestlyTeamBodySchema.parse(req.body);
    return contestlyTeamChangeSchema.parse({ userId, ...(await setContestlyTeam(me.id, userId, action, reason)) });
  });

  app.get("/admin/official-prizes", async (req): Promise<AdminOfficialPrizesView> => {
    requireAdmin(req);
    return adminOfficialPrizesViewSchema.parse(await officialPrizesView());
  });

  /** The two limits, a new version, logged with the reason. */
  app.put("/admin/official-prizes", async (req): Promise<AdminOfficialPrizesView> => {
    const me = requireSuperAdmin(req);
    const { config, reason } = adminOfficialPrizesBodySchema.parse(req.body);
    await db.transaction(async (tx) => {
      const before = await getOfficialPrizesConfig(tx);
      const after = await setOfficialPrizesConfig(tx, config);
      await recordAdminAction(tx, { adminUserId: me.id, action: "config.official_prizes", targetType: "config", targetId: "official_prizes", reason, before, after });
    });
    return adminOfficialPrizesViewSchema.parse(await officialPrizesView());
  });
}
