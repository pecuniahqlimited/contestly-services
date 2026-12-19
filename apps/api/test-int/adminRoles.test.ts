/**
 * Admin roles, the Contestly brand and its prizes (decided 19 Dec 2026): granting, changing and removing roles (super
 * admins only, never your own, never a brand, guest, sim or banned account, always one super admin), what goes with a
 * role (payment permissions, the Contestly team), the ban and deletion paths, SUPER_ADMIN_EMAILS, the platform brand
 * (the import, the script, is_platform never through the API), its team, and its prizes as platform money (funded at
 * publish, refunded on a cancel, winners paid, both limits, the 80% alert) with the invariant that checks them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { InjectOptions } from "fastify";
import { and, eq, inArray, like } from "drizzle-orm";
import {
  adminActions, adminAlerts, adminPermissions, brandMembers, brands, corners, db, deletionBlockers, ensurePlatformBrand, grantConfiguredSuperAdmins,
  ledger, ledgerAccounts, ledgerEntries, makePlatformBrandIn, parties, partyPlayers, platformBrandId, platformAccountValues, setAdminRole, sql, userIdentities,
  users, type User,
} from "@contestly/db";
import { findBreaches } from "@contestly/payments";
import { kobo } from "@contestly/shared";
import { lagosMonth } from "@contestly/shared/adminRoles";
import { as, asBrand, hostQuestions, makeBrand, makeUser, testApp } from "./harness.js";
import { settle } from "../../worker/src/partySettle.js";

type App = Awaited<ReturnType<typeof testApp>>["app"];
let app: App;
let superA: User, superB: User, admin: User, plain: User;
let n = 0;
const name = (p: string) => `${p}${++n}`;
const call = (opts: InjectOptions) => app.inject(opts);
const reload = async (u: { id: string }) => (await db.select().from(users).where(eq(users.id, u.id)))[0];
const setRole = (actor: User, target: { id: string }, role: "admin" | "super_admin" | null, reason = "test") =>
  call({ method: "PUT", url: `/admin/users/${target.id}/role`, headers: as(actor), payload: { role, reason } });
const actionsOn = (targetId: string, action: string) => db.select().from(adminActions).where(and(eq(adminActions.targetId, targetId), eq(adminActions.action, action)));

/** The super admins the other files left (DEV_ADMIN_HANDLES' test makes one): put to admin while a test needs to be the only ones, then back. */
async function onlyTheseSuperAdmins<T>(keep: User[], fn: () => Promise<T>): Promise<T> {
  const others = await db.select({ id: users.id }).from(users).where(and(eq(users.adminRole, "super_admin")));
  const away = others.map((o) => o.id).filter((id) => !keep.some((k) => k.id === id));
  if (away.length) await db.update(users).set({ adminRole: "admin" }).where(inArray(users.id, away)); // TEST-ONLY
  try { return await fn(); } finally {
    if (away.length) await db.update(users).set({ adminRole: "super_admin" }).where(inArray(users.id, away)); // TEST-ONLY
  }
}

beforeAll(async () => {
  ({ app } = await testApp());
  superA = await makeUser("rsupa", { adminRole: "super_admin" });
  superB = await makeUser("rsupb", { adminRole: "super_admin" });
  admin = await makeUser("radmin", { adminRole: "admin" });
  plain = await makeUser("rplain");
});
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("roles", () => {
  it("only super admins change roles; anyone with a role reads the list", async () => {
    const target = await makeUser(name("rtgt"));
    expect([(await setRole(admin, target, "admin")).statusCode, (await setRole(admin, target, "admin")).json().error]).toEqual([403, "super_admin_only"]);
    expect((await setRole(plain, target, "admin")).json().error).toBe("admin_only");
    const list = await call({ method: "GET", url: "/admin/admins", headers: as(admin) });
    expect(list.statusCode).toBe(200);
    expect(list.json().admins.map((a: { id: string }) => a.id)).toEqual(expect.arrayContaining([superA.id, superB.id, admin.id]));
    expect((await call({ method: "GET", url: "/admin/admins", headers: as(plain) })).statusCode).toBe(403);
  });

  it("grant, change and remove, each logged with its reason; the list says since when and by whom", async () => {
    const target = await makeUser(name("rgrant"));
    const granted = await setRole(superA, target, "admin", "Runs support");
    expect([granted.statusCode, granted.json().role]).toEqual([200, "admin"]);
    const row = (await call({ method: "GET", url: "/admin/admins", headers: as(superA) })).json().admins.find((a: { id: string }) => a.id === target.id);
    expect(row).toMatchObject({ role: "admin", grantedBy: { id: superA.id } });
    expect(row.since).toBeTruthy();
    expect((await setRole(superA, target, "super_admin", "Owns the console")).json().role).toBe("super_admin");
    expect((await setRole(superA, target, "super_admin", "again")).json().role).toBe("super_admin"); // the same: nothing logged
    expect((await setRole(superA, target, null, "Left the team")).json().role).toBeNull();
    const log = (await actionsOn(target.id, "admin.role")).map((a) => [a.reason, (a.before as { role: string }).role, (a.after as { role: string }).role]);
    expect(log).toEqual(expect.arrayContaining([["Runs support", null, "admin"], ["Owns the console", "admin", "super_admin"], ["Left the team", "super_admin", null]]));
    expect(log).toHaveLength(3);
    expect((await reload(target)).adminRole).toBeNull();
    // A reason is required.
    expect((await call({ method: "PUT", url: `/admin/users/${target.id}/role`, headers: as(superA), payload: { role: "admin" } })).statusCode).toBe(400);
  });

  it("never your own, and never a brand, guest, sim, banned or deleted account", async () => {
    expect((await setRole(superA, superA, "admin")).json().error).toBe("cannot_change_own_role");
    const owner = await makeUser(name("rown"));
    const cases: [string, User][] = [
      ["brand", await makeBrand(owner)],
      ["guest", await makeUser(name("rguest"), { isGuest: true, email: null, emailVerifiedAt: null })],
      ["sim", await makeUser(name("rsim"), { isSim: true })],
      ["banned", await makeUser(name("rban"), { bannedAt: new Date() })],
      ["deleted", await makeUser(name("rdel"), { deletedAt: new Date() })],
    ];
    for (const [why, u] of cases) {
      const r = await setRole(superA, u, "admin");
      expect([r.statusCode, r.json().error, r.json().details?.why], why).toEqual([409, "role_not_allowed", why]);
    }
  });

  it("there is always a super admin: the last one can't be demoted, removed, banned or deleted", async () => {
    const a = await makeUser(name("rlasta"), { adminRole: "super_admin" });
    const b = await makeUser(name("rlastb"), { adminRole: "super_admin" });
    await onlyTheseSuperAdmins([a, b], async () => {
      expect((await setRole(a, b, "admin")).statusCode).toBe(200);
      // The two demoting each other at once: the second, now without the role, finds a the last one.
      await expect(setAdminRole(b.id, a.id, "admin", "race")).rejects.toMatchObject({ message: "last_super_admin", statusCode: 409 });
      await expect(setAdminRole(b.id, a.id, null, "race")).rejects.toMatchObject({ message: "last_super_admin" });
      const ban = await call({ method: "POST", url: `/admin/users/${a.id}/ban`, headers: as(b), payload: { reason: "test" } });
      expect([ban.statusCode, ban.json().error]).toEqual([409, "last_super_admin"]);
      expect(await deletionBlockers(db, a.id)).toContain("last_super_admin");
      expect((await reload(a)).adminRole).toBe("super_admin");
      await db.update(users).set({ adminRole: "super_admin" }).where(eq(users.id, b.id)); // TEST-ONLY: two again
      expect(await deletionBlockers(db, a.id)).not.toContain("last_super_admin");
    });
  });

  it("removing a role takes the payment permissions (pending grants superseded) and the Contestly team place with it", async () => {
    await ensurePlatformBrand("test");
    const target = await makeUser(name("rperm"), { adminRole: "admin" });
    await db.insert(adminPermissions).values({ userId: target.id, permission: "payments.view", grantedByUserId: superA.id, confirmedByUserId: superB.id });
    expect((await call({ method: "PUT", url: `/admin/brands/contestly/team/${target.id}`, headers: as(superA), payload: { action: "add", reason: "hosts for us" } })).statusCode).toBe(200);
    expect((await setRole(superA, target, null, "moved on")).statusCode).toBe(200);
    expect(await db.select().from(adminPermissions).where(eq(adminPermissions.userId, target.id))).toEqual([]);
    expect(await actionsOn(target.id, "payments.permissions_removed_with_role")).toHaveLength(1);
    expect(await db.select().from(brandMembers).where(eq(brandMembers.userId, target.id))).toEqual([]);
    expect((await actionsOn(target.id, "contestly.team_remove"))[0].reason).toBe("moved on");
  });

  it("a ban takes the role, logged; an unban doesn't give it back", async () => {
    const target = await makeUser(name("rbanned"), { adminRole: "admin" });
    expect((await call({ method: "POST", url: `/admin/users/${target.id}/ban`, headers: as(admin), payload: { reason: "abuse" } })).statusCode).toBe(200);
    expect((await reload(target)).adminRole).toBeNull();
    expect((await actionsOn(target.id, "admin.role_removed_by_ban"))[0]).toMatchObject({ reason: "abuse", adminUserId: admin.id });
    await call({ method: "POST", url: `/admin/users/${target.id}/unban`, headers: as(admin), payload: { reason: "appeal" } });
    expect((await reload(target)).adminRole).toBeNull();
  });

  it("deleting an account takes the role, logged as the system", async () => {
    const { markReverified } = await import("../src/reverify.js");
    const target = await makeUser(name("rdelete"), { adminRole: "admin" });
    await markReverified(target.id);
    const r = await call({ method: "DELETE", url: "/me", headers: as(target), payload: {} });
    expect(r.statusCode, r.body).toBeLessThan(300);
    expect((await reload(target)).adminRole).toBeNull();
    expect((await actionsOn(target.id, "admin.role_removed_by_deletion"))[0].reason).toBe("account_deleted");
  });

  it("/me and the admin session say which role", async () => {
    expect((await call({ method: "GET", url: "/me", headers: as(superA) })).json()).toMatchObject({ isAdmin: true, adminRole: "super_admin" });
    expect((await call({ method: "GET", url: "/admin/session", headers: as(admin) })).json().role).toBe("admin");
    expect((await call({ method: "GET", url: "/me", headers: as(plain) })).json()).toMatchObject({ isAdmin: false, adminRole: null });
  });
});

describe("SUPER_ADMIN_EMAILS", () => {
  it("grants super admin to verified emails only, logged as the system, never takes anything away", async () => {
    const yes = await makeUser(name("rboot"));
    const unverified = await makeUser(name("rbootu"), { emailVerifiedAt: null });
    const env = { SUPER_ADMIN_EMAILS: ` ${yes.email!.toUpperCase()} , ${unverified.email}` };
    expect(await grantConfiguredSuperAdmins(env)).toBe(1);
    expect((await reload(yes)).adminRole).toBe("super_admin");
    expect((await reload(unverified)).adminRole).toBeNull();
    expect((await actionsOn(yes.id, "admin.role"))[0].reason).toBe("SUPER_ADMIN_EMAILS");
    expect(await grantConfiguredSuperAdmins(env)).toBe(0); // again: nothing
    expect(await grantConfiguredSuperAdmins({})).toBe(0);
    expect((await reload(yes)).adminRole).toBe("super_admin");
  });
});

describe("the Contestly brand", () => {
  it("npm run contestly:brand: a verified platform brand with an official corner, no team, once", async () => {
    const first = await ensurePlatformBrand("test");
    const again = await ensurePlatformBrand("test");
    expect(again).toEqual({ brandId: first.brandId, created: false });
    const [account] = await db.select().from(users).where(eq(users.id, first.brandId));
    expect(account).toMatchObject({ handle: "contestly", displayName: "Contestly", isBrand: true, isVerified: true, email: null });
    const [brand] = await db.select().from(brands).where(eq(brands.id, first.brandId));
    expect(brand).toMatchObject({ isPlatform: true, verificationStatus: "verified" });
    const [corner] = await db.select().from(corners).where(eq(corners.ownerUserId, first.brandId));
    expect(corner).toMatchObject({ status: "unlocked", official: true });
    expect((await db.select().from(brandMembers).where(and(eq(brandMembers.brandId, first.brandId), eq(brandMembers.role, "owner"))))).toEqual([]);
  });

  it("the import: an old account becomes the platform brand, keeping its old id for the corners import", async () => {
    // In a transaction rolled back: this database already has one (the index allows only one).
    await db.transaction(async (tx) => {
      await tx.update(brands).set({ isPlatform: false }).where(eq(brands.isPlatform, true)); // TEST-ONLY, rolled back
      const [acct] = await tx.insert(users).values({ ...platformAccountValues(), handle: "contestlyx" }).returning();
      await tx.insert(userIdentities).values({ provider: "supabase", externalId: "old-hq", userId: acct.id });
      await makePlatformBrandIn(tx, acct.id, "Contestly_HQ in the current app (migration)");
      expect(await platformBrandId(tx)).toBe(acct.id);
      const [b] = await tx.select().from(brands).where(eq(brands.id, acct.id));
      expect(b).toMatchObject({ isPlatform: true, verificationStatus: "verified" });
      expect((await tx.select().from(adminActions).where(and(eq(adminActions.targetId, acct.id), eq(adminActions.action, "brand.platform"))))).toHaveLength(1);
      tx.rollback();
    }).catch((e) => { if (!/Rollback/.test(String(e?.message))) throw e; });
  });

  it("is_platform is never set through the API, and only one brand holds it", async () => {
    const owner = await makeUser(name("rbown"));
    const created = await call({ method: "POST", url: "/brands", headers: as(owner), payload: { name: "Sneaky", handle: `sneaky${n}`, logoEmoji: "🏷️", cashPrizes: false, isPlatform: true } });
    const brandId = created.json().id ?? created.json().brand?.id;
    if (created.statusCode < 300) {
      expect((await db.select().from(brands).where(eq(brands.id, brandId)))[0].isPlatform).toBe(false);
      await call({ method: "PATCH", url: `/brands/${brandId}`, headers: as(owner), payload: { isPlatform: true } });
      expect((await db.select().from(brands).where(eq(brands.id, brandId)))[0].isPlatform).toBe(false);
    }
    expect(await db.select().from(brands).where(eq(brands.isPlatform, true))).toHaveLength(1);
  });

  it("its team: super admins add and remove people with a role; members act as Contestly; its team and wallet stay locked", async () => {
    const { brandId } = await ensurePlatformBrand("test");
    const contestly = { id: brandId };
    const member = await makeUser(name("rteam"), { adminRole: "admin" });
    const put = (actor: User, u: User, action: "add" | "remove") => call({ method: "PUT", url: `/admin/brands/contestly/team/${u.id}`, headers: as(actor), payload: { action, reason: "test" } });
    expect((await put(admin, member, "add")).json().error).toBe("super_admin_only");
    expect((await put(superA, plain, "add")).json().error).toBe("needs_admin_role");
    expect((await put(superA, member, "add")).json()).toMatchObject({ member: true });
    expect((await call({ method: "GET", url: "/admin/brands/contestly/team", headers: as(admin) })).json().team.map((m: User) => m.id)).toContain(member.id);
    // Acting as Contestly: a free party, hosted by Contestly.
    const party = await call({ method: "POST", url: "/parties", headers: asBrand(member, contestly), payload: { title: "Contestly quiz", lanes: ["Afrobeats"], questions: hostQuestions(), funding: "pooled", entryKobo: 0, maxPlayers: 6, split: "winner" } });
    expect(party.statusCode, party.body).toBe(201);
    expect((await db.select().from(parties).where(eq(parties.id, party.json().id)))[0].brandId).toBe(brandId);
    // Nobody runs its team or its wallet through the brand routes.
    const invite = await call({ method: "POST", url: `/brands/${brandId}/invites`, headers: as(member), payload: { handle: plain.handle, role: "host" } });
    expect([invite.statusCode, invite.json().error]).toEqual([403, "platform_brand_locked"]);
    const topup = await call({ method: "POST", url: "/wallet/topups", headers: asBrand(member, contestly), payload: { nairaAmount: 1_000 } });
    expect([topup.statusCode, topup.json().error]).toEqual([403, "platform_brand_locked"]);
    // Off the team: they can't act as it any more.
    expect((await put(superA, member, "remove")).json()).toMatchObject({ member: false });
    expect([403, 404]).toContain((await call({ method: "GET", url: "/wallet", headers: asBrand(member, contestly) })).statusCode);
    expect((await actionsOn(member.id, "contestly.team_add"))).toHaveLength(1);
  });
});

describe("Contestly's prizes are platform money", () => {
  const settleDeps = { emit: async () => undefined, publishLine: async () => undefined, queueRecordProgress: async () => undefined };
  let host: User;
  let contestly: { id: string };
  const prizeParty = (hostPoolKobo: number) => ({ title: "Contestly cash night", lanes: ["Afrobeats"], questions: hostQuestions(), funding: "host", prizeKind: "cash", hostPoolKobo, entryKobo: 0, maxPlayers: 4, split: "winner" });
  const publish = (hostPoolKobo: number) => call({ method: "POST", url: "/parties", headers: asBrand(host, contestly), payload: prizeParty(hostPoolKobo) });
  const limits = (maxPrizePerPartyKobo: number, monthlyBudgetKobo: number, actor = superA) =>
    call({ method: "PUT", url: "/admin/official-prizes", headers: as(actor), payload: { config: { maxPrizePerPartyKobo, monthlyBudgetKobo }, reason: "test" } });
  const official = async () => {
    const [a] = await db.select().from(ledgerAccounts).where(and(eq(ledgerAccounts.kind, "prize_funding"), eq(ledgerAccounts.scope, "official_parties")));
    return Number(a?.balanceKobo ?? 0);
  };

  beforeAll(async () => {
    contestly = { id: (await ensurePlatformBrand("test")).brandId };
    host = await makeUser(name("rhost"), { adminRole: "admin" });
    await call({ method: "PUT", url: `/admin/brands/contestly/team/${host.id}`, headers: as(superA), payload: { action: "add", reason: "test" } });
  });

  it("the limits: super admins only, logged; both 0 at start refuses any cash prize", async () => {
    const view = (await call({ method: "GET", url: "/admin/official-prizes", headers: as(admin) })).json();
    expect(view.config).toEqual({ maxPrizePerPartyKobo: 0, monthlyBudgetKobo: 0 });
    const refused = await publish(kobo(1_000));
    expect([refused.statusCode, refused.json().error, refused.json().details]).toEqual([403, "official_prize_over_limit", { limit: "per_party", leftKobo: 0 }]);
    expect((await limits(kobo(5_000), kobo(10_000), admin)).json().error).toBe("super_admin_only");
    expect((await limits(kobo(5_000), kobo(10_000))).statusCode).toBe(200);
    expect((await db.select().from(adminActions).where(eq(adminActions.action, "config.official_prizes")))).toHaveLength(1);
  });

  it("publish funds the pot from platform money, never the brand's wallet; over a limit is refused with what's left", async () => {
    // The builder, acting as Contestly, sees its own limits (no fee); as anyone else, none.
    const lim = (await call({ method: "GET", url: "/parties/limits", headers: asBrand(host, contestly) })).json();
    expect(lim.official).toEqual({ maxPrizePerPartyKobo: kobo(5_000), leftKobo: kobo(10_000) });
    expect(lim.hostPrizeCapKobo).toBeLessThanOrEqual(kobo(5_000));
    expect((await call({ method: "GET", url: "/parties/limits", headers: as(host) })).json().official).toBeNull();
    const walletBefore = await ledger.balances(contestly.id);
    const fundsBefore = await official();
    const res = await publish(kobo(4_000));
    expect(res.statusCode, res.body).toBe(201);
    const id = res.json().id as string;
    expect(await official()).toBe(fundsBefore - kobo(4_000));
    expect(await ledger.balances(contestly.id)).toEqual(walletBefore);
    const [p] = await db.select().from(parties).where(eq(parties.id, id));
    expect(p.feeKobo).toBe(0);
    const over = await publish(kobo(6_000));
    expect(over.json().details).toEqual({ limit: "per_party", leftKobo: kobo(5_000) });
    const month = await publish(kobo(5_000)); // 4,000 + 5,000 > the 10,000 budget? No: 9,000 fits.
    expect(month.statusCode).toBe(201);
    const third = await publish(kobo(2_000));
    expect([third.statusCode, third.json().details]).toEqual([403, { limit: "monthly", leftKobo: kobo(1_000) }]);
    // 9,000 of 10,000: the 80% alert, once for the month.
    const alerts = await db.select().from(adminAlerts).where(eq(adminAlerts.dedupeKey, `official_prizes_budget:${lagosMonth(new Date()).month}`));
    expect(alerts).toHaveLength(1);
    const view = (await call({ method: "GET", url: "/admin/official-prizes", headers: as(admin) })).json();
    expect(view).toMatchObject({ spentKobo: kobo(9_000), leftKobo: kobo(1_000) });
    expect(view.parties.map((x: { id: string }) => x.id)).toContain(id);
    expect(view.parties.find((x: { id: string }) => x.id === id).publishedBy.id).toBe(host.id);
    // Cancelling puts it back where it came from, and frees the budget.
    const funds = await official();
    const cancelled = await call({ method: "POST", url: `/parties/${id}/cancel`, headers: as(host), payload: {} });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(await official()).toBe(funds + kobo(4_000));
    expect(await ledger.balances(contestly.id)).toEqual(walletBefore);
    expect((await call({ method: "GET", url: "/admin/official-prizes", headers: as(admin) })).json().spentKobo).toBe(kobo(5_000));
    expect((await findBreaches(db)).filter((b) => b.kind === "official_prizes")).toEqual([]);
  });

  it("winners are paid from the pot as in any host's party", async () => {
    await limits(kobo(5_000), kobo(100_000));
    const id = (await publish(kobo(3_000))).json().id as string;
    const [w1, w2] = [await makeUser(name("rwin")), await makeUser(name("rrun"))];
    for (const u of [w1, w2]) expect((await call({ method: "POST", url: `/parties/${id}/join`, headers: as(u) })).statusCode).toBe(201);
    await db.update(parties).set({ status: "live", liveAt: new Date() }).where(eq(parties.id, id));
    for (const [i, u] of [w1, w2].entries()) await db.update(partyPlayers).set({ rank: i + 1, score: 100 * (2 - i) }).where(and(eq(partyPlayers.partyId, id), eq(partyPlayers.userId, u.id)));
    await settle(settleDeps, id);
    expect((await ledger.balances(w1.id)).cashKobo).toBe(kobo(3_000));
    const [pot] = await db.select().from(ledgerAccounts).where(and(eq(ledgerAccounts.kind, "party_pot"), eq(ledgerAccounts.scope, id)));
    expect(Number(pot.balanceKobo)).toBe(0);
    expect((await findBreaches(db)).filter((b) => b.kind === "official_prizes")).toEqual([]);
  });

  it("the invariant catches platform prize money moved for anything but Contestly's parties", async () => {
    await db.transaction(async (tx) => {
      const other = (await tx.select({ id: parties.id }).from(parties).where(like(parties.title, "%")).limit(1))[0];
      await ledger.journal(tx, {
        type: "party_fund", refType: "party", refId: other.id, idempotencyKey: `test_bad_official:${other.id}`,
        legs: [{ account: { system: "prize_funding", scope: "official_parties" }, amountKobo: -1 }, { account: { system: "party_pot", scope: other.id }, amountKobo: 1 }],
      });
      expect((await findBreaches(tx)).some((b) => b.kind === "official_prizes")).toBe(true);
      tx.rollback();
    }).catch((e) => { if (!/Rollback/.test(String(e?.message))) throw e; });
    expect((await db.select().from(ledgerEntries).where(like(ledgerEntries.idempotencyKey, "test_bad_official:%")))).toEqual([]);
  });
});
