import { describe, expect, it } from "vitest";
import * as root from "../src/index.js";
import { hasAdminRole, isSuperAdmin, lagosMonth, officialPrizesConfigSchema, adminRoleBodySchema } from "../src/adminRoles.js";

describe("admin roles", () => {
  it("either role is an admin; only super_admin is a super admin", () => {
    expect([null, "admin", "super_admin"].map((adminRole) => hasAdminRole({ adminRole: adminRole as never }))).toEqual([false, true, true]);
    expect([null, "admin", "super_admin"].map((adminRole) => isSuperAdmin({ adminRole: adminRole as never }))).toEqual([false, false, true]);
  });
  it("a role change needs a reason; null removes", () => {
    expect(adminRoleBodySchema.safeParse({ role: null, reason: "left" }).success).toBe(true);
    expect(adminRoleBodySchema.safeParse({ role: "admin" }).success).toBe(false);
    expect(adminRoleBodySchema.safeParse({ role: "owner", reason: "x" }).success).toBe(false);
  });
  it("Contestly's limits are whole kobo, never negative", () => {
    expect(officialPrizesConfigSchema.safeParse({ maxPrizePerPartyKobo: 0, monthlyBudgetKobo: 100 }).success).toBe(true);
    expect(officialPrizesConfigSchema.safeParse({ maxPrizePerPartyKobo: -1, monthlyBudgetKobo: 0 }).success).toBe(false);
    expect(officialPrizesConfigSchema.safeParse({ maxPrizePerPartyKobo: 1.5, monthlyBudgetKobo: 0 }).success).toBe(false);
  });
});

describe("lagosMonth", () => {
  it("is the Africa/Lagos month (UTC+1): 23:30 UTC on the last day is already next month", () => {
    expect(lagosMonth(new Date("2026-12-31T22:59:59Z")).month).toBe("2026-12");
    expect(lagosMonth(new Date("2026-12-31T23:00:00Z")).month).toBe("2027-01");
    const { start, end } = lagosMonth(new Date("2026-02-14T12:00:00Z"));
    expect([start.toISOString(), end.toISOString()]).toEqual(["2026-01-31T23:00:00.000Z", "2026-02-28T23:00:00.000Z"]);
  });
});

describe("@contestly/shared/adminRoles", () => {
  it("resolves by its subpath; the root has only the role list", async () => {
    const sub = await import("@contestly/shared/adminRoles");
    expect(sub.adminsListSchema).toBeDefined();
    expect(sub.OFFICIAL_PRIZE_OVER_LIMIT).toBe("official_prize_over_limit");
    expect(Object.keys(root)).toContain("ADMIN_ROLES");
    for (const name of ["isSuperAdmin", "OFFICIAL_PRIZE_OVER_LIMIT", "LAST_SUPER_ADMIN", "adminsListSchema", "adminOfficialPrizesViewSchema", "lagosMonth", "contestlyTeamSchema"]) expect(Object.keys(root)).not.toContain(name);
  });
});
