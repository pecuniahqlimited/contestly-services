/**
 * Admin roles (decided 19 Dec 2026): an account is an admin or a super admin, or neither. Either role runs the
 * console; payment permissions are granted on top, separately (ADR 0013). Only a super admin manages roles, the
 * Contestly brand's team and Contestly's prize limits. There is always at least one super admin.
 * The console's contract: the `@contestly/shared/adminRoles` subpath, which the root leaves out (the app's startup
 * never needs it); the roles and codes come from adminRole.ts, in both.
 */
import { z } from "zod";
import { reasonSchema } from "./admin.js";
import { ADMIN_ROLES, type AdminRole } from "./adminRole.js";

export * from "./adminRole.js";

/** Either role passes requireAdmin. */
export const hasAdminRole = (u: { adminRole: AdminRole | null }) => u.adminRole !== null;
export const isSuperAdmin = (u: { adminRole: AdminRole | null }) => u.adminRole === "super_admin";

/** 403: a super-admin-only route or action, asked by an admin. */
export const SUPER_ADMIN_ONLY = "super_admin_only";
/** 409: the change would leave no super admin (removing, demoting, banning or deleting the last one). */
export const LAST_SUPER_ADMIN = "last_super_admin";
/** 409: roles go to signed-up, live, unbanned people only (never a brand, guest, sim or system account); `why` says which. */
export const ROLE_NOT_ALLOWED = "role_not_allowed";
/** 409: nobody changes their own role. */
export const CANNOT_CHANGE_OWN_ROLE = "cannot_change_own_role";
/** 409: the Contestly team is for people with a role. */
export const NEEDS_ADMIN_ROLE = "needs_admin_role";
/** 403: something the platform brand never does through the brand routes (its team, its wallet, ownership). */
export const PLATFORM_BRAND_LOCKED = "platform_brand_locked";
/** 403: a Contestly prize over the per-party limit or this month's budget; details { limit, leftKobo }. */
export const OFFICIAL_PRIZE_OVER_LIMIT = "official_prize_over_limit";

/** The reason SUPER_ADMIN_EMAILS grants are logged with. */
export const SUPER_ADMIN_EMAILS_REASON = "SUPER_ADMIN_EMAILS";


/** PUT /admin/users/:id/role: grant, change or (null) remove. */
export const adminRoleBodySchema = z.object({ role: z.enum(ADMIN_ROLES).nullable(), reason: reasonSchema });
export const adminRoleViewSchema = z.object({ userId: z.string().uuid(), role: z.enum(ADMIN_ROLES).nullable() });

const isoOrNull = z.string().datetime().nullable();
/** GET /admin/admins: everyone with a role. */
export const adminsListSchema = z.object({
  admins: z.array(z.object({
    id: z.string().uuid(), handle: z.string(), displayName: z.string(), avatarEmoji: z.string(),
    role: z.enum(ADMIN_ROLES), since: isoOrNull,
    grantedBy: z.object({ id: z.string().uuid(), handle: z.string(), displayName: z.string() }).nullable(),
    /** On the Contestly brand's team. */
    contestlyTeam: z.boolean(),
  })),
  superAdminCount: z.number().int(),
});
export type AdminsList = z.infer<typeof adminsListSchema>;

/** PUT /admin/brands/contestly/team/:userId. */
export const contestlyTeamBodySchema = z.object({ action: z.enum(["add", "remove"]), reason: reasonSchema });
export type ContestlyTeamBody = z.infer<typeof contestlyTeamBodySchema>;
/** GET /admin/brands/contestly/team: the platform brand's team (people with an admin role). */
export const contestlyTeamSchema = z.object({
  team: z.array(z.object({ id: z.string().uuid(), handle: z.string(), displayName: z.string(), avatarEmoji: z.string(), adminRole: z.enum(ADMIN_ROLES).nullable() })),
});
export type ContestlyTeam = z.infer<typeof contestlyTeamSchema>;
/** PUT /admin/brands/contestly/team/:userId's answer. */
export const contestlyTeamChangeSchema = z.object({ userId: z.string().uuid(), member: z.boolean() });

// ---- Contestly's prizes: platform money (app_config "official_prizes") ------------------------------

export const officialPrizesConfigSchema = z.object({
  maxPrizePerPartyKobo: z.number().int().min(0),
  /** Per Africa/Lagos calendar month. */
  monthlyBudgetKobo: z.number().int().min(0),
});
export type OfficialPrizesConfig = z.infer<typeof officialPrizesConfigSchema>;
export const DEFAULT_OFFICIAL_PRIZES: OfficialPrizesConfig = { maxPrizePerPartyKobo: 0, monthlyBudgetKobo: 0 };
/** A month's spend at this share of its budget raises one warning alert. */
export const OFFICIAL_BUDGET_ALERT_SHARE = 0.8;

export const adminOfficialPrizesBodySchema = z.object({ config: officialPrizesConfigSchema, reason: reasonSchema });
/** GET /admin/official-prizes: the limits, this month's spend, and each party funded this month. */
export const adminOfficialPrizesViewSchema = z.object({
  config: officialPrizesConfigSchema, version: z.number().int(),
  /** The Lagos month, YYYY-MM. */
  month: z.string(),
  spentKobo: z.number().int(), leftKobo: z.number().int(),
  parties: z.array(z.object({
    id: z.string().uuid(), title: z.string(), status: z.string(), prizeKobo: z.number().int(), createdAt: z.string().datetime(),
    publishedBy: z.object({ id: z.string().uuid(), handle: z.string(), displayName: z.string() }),
  })),
});
export type AdminOfficialPrizesView = z.infer<typeof adminOfficialPrizesViewSchema>;

/** The Africa/Lagos month (YYYY-MM) a moment falls in, and when that month starts and ends (UTC instants). */
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
export function lagosMonth(at: Date = new Date()): { month: string; start: Date; end: Date } {
  const local = new Date(at.getTime() + LAGOS_OFFSET_MS);
  const y = local.getUTCFullYear(), m = local.getUTCMonth();
  return {
    month: `${y}-${String(m + 1).padStart(2, "0")}`,
    start: new Date(Date.UTC(y, m, 1) - LAGOS_OFFSET_MS),
    end: new Date(Date.UTC(y, m + 1, 1) - LAGOS_OFFSET_MS),
  };
}
