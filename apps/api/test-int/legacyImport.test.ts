/**
 * The old app's accounts import (scripts/migrate-legacy.ts, ADR 0018, ADR 0022) as a dry run: its write and its
 * reconciliation inside one transaction, looked at, then rolled back. Linked-withdrawal cases: a member of a case
 * confirmed as farming arrives banned (legacy_farming, the case id as the note, logged as the system, cash carried
 * into a frozen wallet) and blocked; a member of a case under review is blocked only; a released member is neither.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TransactionRollbackError, and, eq, inArray } from "drizzle-orm";
import { adminActions, db, isWalletFrozen, ledgerAccounts, systemActorId, userIdentities, users, withdrawalBlocks } from "@contestly/db";
import { caseBlocks, reconcile, write, LEGACY_FARMING_BAN_CATEGORY, type Legacy, type LegacyCaseMember } from "../../../scripts/migrate-legacy.js";
import { tag } from "./harness.js";

const at = new Date("2025-03-01T10:00:00Z");
const old = (name: string, cashKobo: number): Legacy => ({
  id: randomUUID(), email: `${name}.${tag}@legacy.test`, confirmedAt: at, createdAt: at, meta: null, bannedUntil: null,
  username: `${name}${tag}`, status: "active", chatBannedUntil: null, displayName: name, cashKobo, gender: null, birthYear: null,
});

describe("the old app's accounts import: linked-withdrawal cases", () => {
  it("bans and blocks a confirmed case's members, blocks a pending case's, and leaves a released member alone", async () => {
    const farmer = old("farmer", 250_000), farmer2 = { ...old("farmtwo", 0), status: "deactivated" }, released = old("released", 10_000), pending = old("pending", 40_000);
    const confirmedCase = randomUUID(), pendingCase = randomUUID();
    const members: LegacyCaseMember[] = [
      { caseId: confirmedCase, userId: farmer.id, status: "confirmed_farming", releasedAt: null },
      { caseId: confirmedCase, userId: farmer2.id, status: "confirmed_farming", releasedAt: null },
      { caseId: confirmedCase, userId: released.id, status: "confirmed_farming", releasedAt: at },
      { caseId: pendingCase, userId: pending.id, status: "pending_review", releasedAt: null },
    ];
    const toImport = [farmer, farmer2, released, pending];
    const total = toImport.reduce((a, r) => a + r.cashKobo, 0);
    let report = "";
    let seen: {
      people: Map<string, typeof users.$inferSelect>; blocks: (typeof withdrawalBlocks.$inferSelect)[]; bans: (typeof adminActions.$inferSelect)[];
      cash: Map<string, number>; system: string; rerun: string;
    } | undefined;

    await db.transaction(async (tx) => {
      report = await write(tx, toImport, new Map(), caseBlocks(members));
      await reconcile(tx, toImport, total);
      const idents = await tx.select().from(userIdentities).where(and(eq(userIdentities.provider, "supabase"), inArray(userIdentities.externalId, toImport.map((r) => r.id))));
      const here = new Map(idents.map((i) => [i.externalId, i.userId]));
      const rows = await tx.select().from(users).where(inArray(users.id, [...here.values()]));
      const people = new Map(toImport.map((r) => [r.id, rows.find((u) => u.id === here.get(r.id))!]));
      const ids = [...here.values()];
      const accounts = await tx.select().from(ledgerAccounts).where(and(inArray(ledgerAccounts.userId, ids), eq(ledgerAccounts.kind, "cash")));
      seen = {
        people,
        blocks: await tx.select().from(withdrawalBlocks).where(inArray(withdrawalBlocks.userId, ids)),
        bans: await tx.select().from(adminActions).where(and(eq(adminActions.action, "user.ban"), inArray(adminActions.targetId, ids))),
        cash: new Map(accounts.map((a) => [a.userId!, Number(a.balanceKobo)])),
        system: await systemActorId(tx),
        // Run again on top of it: nothing new.
        rerun: await write(tx, toImport, new Map(), caseBlocks(members)),
      };
      tx.rollback();
    }).catch((e) => { if (!(e instanceof TransactionRollbackError)) throw e; });

    const s = seen!;
    const f = s.people.get(farmer.id)!, f2 = s.people.get(farmer2.id)!, r = s.people.get(released.id)!, p = s.people.get(pending.id)!;
    const blocksOf = (id: string) => s.blocks.filter((b) => b.userId === id).map((b) => b.ref);

    // Confirmed farming: banned for good, its category and the case as the note, logged as the system; blocked; cash carried, frozen.
    for (const u of [f, f2]) {
      expect(u).toMatchObject({ banCategory: LEGACY_FARMING_BAN_CATEGORY, bannedUntil: null, banReason: `Old app linked-withdrawal case ${confirmedCase}: confirmed farming (migration)` });
      expect(u.bannedAt).not.toBeNull();
      expect(isWalletFrozen(u)).toBe(true);
      expect(s.bans.filter((b) => b.targetId === u.id)).toEqual([expect.objectContaining({ adminUserId: s.system, reason: u.banReason })]);
    }
    expect(blocksOf(f.id)).toEqual([`${confirmedCase}:${farmer.id}`]);
    expect(blocksOf(f2.id)).toEqual([`${confirmedCase}:${farmer2.id}`]);
    expect(s.cash.get(f.id)).toBe(250_000);

    // Under review: blocked only.
    expect(p.bannedAt).toBeNull();
    expect(blocksOf(p.id)).toEqual([`${pendingCase}:${pending.id}`]);
    // Released: neither.
    expect(r.bannedAt).toBeNull();
    expect(blocksOf(r.id)).toEqual([]);
    expect(s.cash.get(r.id)).toBe(10_000);

    // The report lists who was banned and why.
    expect(report).toContain("banned (confirmed farming): 2 (2 banned now, 0 already banned)");
    expect(report).toContain(`  banned (confirmed farming): old ${farmer.id} → ${f.id} (@${f.handle}), case ${confirmedCase}`);
    expect(report).toContain(`  banned (confirmed farming): old ${farmer2.id} → ${f2.id} (@${f2.handle}), case ${confirmedCase}`);
    expect(report).toContain("banned (deactivated): 0");
    expect(s.rerun).toContain("banned (confirmed farming): 2 (0 banned now, 2 already banned)");
  });
});
