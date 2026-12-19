/**
 * The platform's own brand, Contestly (decided 19 Dec 2026; ADR 0017): a verified brand account nobody signs in
 * as, owning the official corner. brands.is_platform marks it (at most one, by index), set only here: by the old
 * app's import (Contestly_HQ arrives as it) or by `npm run contestly:brand` on a fresh database, never through the
 * API. It has no owner; its team is people with an admin role, added and removed by super admins. Its cash prizes
 * are platform money (officialPrizes.ts), so its own wallet is never used.
 */
import { and, eq } from "drizzle-orm";
import { type BrandRole } from "@contestly/shared";
import { NEEDS_ADMIN_ROLE } from "@contestly/shared/adminRoles";
import { db, type Tx } from "./client.js";
import { brandMembers, brands, corners, users, type Brand, type User } from "./schema.js";
import { recordAdminAction, systemActorId } from "./admin.js";

type Conn = Tx | typeof db;

export const PLATFORM_BRAND = { handle: "contestly", name: "Contestly", logoEmoji: "🏆" } as const;
/** The role a Contestly team member holds on the brand: hosts its parties, posts and runs its corner, never its team or wallet. */
export const PLATFORM_TEAM_ROLE: BrandRole = "admin";

/** The platform brand's id, or null where there's none yet. */
export async function platformBrandId(conn: Conn): Promise<string | null> {
  const [row] = await conn.select({ id: brands.id }).from(brands).where(eq(brands.isPlatform, true));
  return row?.id ?? null;
}

export const isPlatformBrand = (b: Pick<Brand, "isPlatform"> | null | undefined) => !!b?.isPlatform;

/**
 * Make an existing brand account (the import's Contestly_HQ) the platform brand, verified, in the caller's
 * transaction: its brands row with is_platform, logged as the system. Its corner comes from the corners import.
 */
export async function makePlatformBrandIn(tx: Tx, accountId: string, reason: string): Promise<Brand> {
  const system = await systemActorId(tx);
  const now = new Date();
  const [brand] = await tx.insert(brands).values({
    id: accountId, isPlatform: true, cashPrizes: true, verificationStatus: "verified", decidedAt: now, decidedByUserId: system, createdByUserId: system,
  }).returning();
  await tx.update(users).set({ isBrand: true, isVerified: true, who: "brand" }).where(eq(users.id, accountId));
  await recordAdminAction(tx, { adminUserId: system, action: "brand.platform", targetType: "brand", targetId: accountId, reason, before: null, after: { isPlatform: true, verificationStatus: "verified" } });
  return brand;
}

/** The account row a platform brand is made on (the handle contestly), for the import and the script. */
export const platformAccountValues = () => ({
  handle: PLATFORM_BRAND.handle, displayName: PLATFORM_BRAND.name, avatarEmoji: PLATFORM_BRAND.logoEmoji, isBrand: true, isVerified: true, who: "brand" as const,
});

/**
 * `npm run contestly:brand`: the platform brand on a database that has none (staging, the dev seed), with its corner
 * unlocked and official, everything logged as the system. Idempotent: a database that has one is left as it is.
 * A handle `contestly` already taken by someone else stops it.
 */
export async function ensurePlatformBrand(reason = "npm run contestly:brand"): Promise<{ brandId: string; created: boolean }> {
  return db.transaction((tx) => ensurePlatformBrandIn(tx, reason));
}

/** The same, in the caller's transaction (the dev seed). */
export async function ensurePlatformBrandIn(tx: Tx, reason: string): Promise<{ brandId: string; created: boolean }> {
  const existing = await platformBrandId(tx);
  if (existing) return { brandId: existing, created: false };
  const [taken] = await tx.select().from(users).where(eq(users.handle, PLATFORM_BRAND.handle));
  if (taken) throw new Error(`the handle "${PLATFORM_BRAND.handle}" belongs to another account (${taken.id}); sort it out first`);
  const [account] = await tx.insert(users).values(platformAccountValues()).returning();
  await makePlatformBrandIn(tx, account.id, reason);
  const system = await systemActorId(tx);
  const [corner] = await tx.insert(corners).values({ ownerUserId: account.id, name: PLATFORM_BRAND.name, status: "unlocked", level: 1, unlockedAt: new Date(), official: true }).returning();
  await recordAdminAction(tx, { adminUserId: system, action: "corner.official", targetType: "corner", targetId: corner.id, reason, before: { official: false }, after: { official: true } });
  return { brandId: account.id, created: true };
}

/**
 * A super admin adds someone with an admin role to the Contestly team, or removes them, logged with the reason.
 * Adding someone without a role is 409 needs_admin_role; adding a member or removing a non-member changes nothing.
 */
export async function setContestlyTeam(actorId: string, userId: string, action: "add" | "remove", reason: string): Promise<{ member: boolean }> {
  return db.transaction(async (tx) => {
    const brandId = await platformBrandId(tx);
    if (!brandId) throw Object.assign(new Error("no_platform_brand"), { statusCode: 404 });
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("no key update");
    if (!u) throw Object.assign(new Error("not_found"), { statusCode: 404 });
    const [m] = await tx.select().from(brandMembers).where(and(eq(brandMembers.brandId, brandId), eq(brandMembers.userId, userId)));
    if (action === "add") {
      if (!u.adminRole || u.deletedAt || u.bannedAt) throw Object.assign(new Error(NEEDS_ADMIN_ROLE), { statusCode: 409 });
      if (m) return { member: true };
      await tx.insert(brandMembers).values({ brandId, userId, role: PLATFORM_TEAM_ROLE });
      await recordAdminAction(tx, { adminUserId: actorId, action: "contestly.team_add", targetType: "user", targetId: userId, reason, before: null, after: { role: PLATFORM_TEAM_ROLE } });
      return { member: true };
    }
    if (!m) return { member: false };
    await tx.delete(brandMembers).where(and(eq(brandMembers.brandId, brandId), eq(brandMembers.userId, userId)));
    await recordAdminAction(tx, { adminUserId: actorId, action: "contestly.team_remove", targetType: "user", targetId: userId, reason, before: { role: m.role }, after: null });
    return { member: false };
  });
}

/** The Contestly team, for the console. */
export async function contestlyTeam(): Promise<Pick<User, "id" | "handle" | "displayName" | "avatarEmoji" | "adminRole">[]> {
  const brandId = await platformBrandId(db);
  if (!brandId) return [];
  return db.select({ id: users.id, handle: users.handle, displayName: users.displayName, avatarEmoji: users.avatarEmoji, adminRole: users.adminRole })
    .from(brandMembers).innerJoin(users, eq(users.id, brandMembers.userId)).where(eq(brandMembers.brandId, brandId)).orderBy(users.handle);
}
