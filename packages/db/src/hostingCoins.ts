/**
 * Coins for hosting (ADR 0020 §7): bonus coins to the public host of a party that counts (ADR 0012's real-player
 * rule, so they can't be farmed with empty parties), paid in record_progress after settlement. One key per party
 * (hosting_coins:<party>), so a replay pays nothing; at most hostingCoinsPerDay parties a Lagos day per host. The
 * amount and the cap are admin config (party config); 0 coins pays nothing. Coins are never withdrawable.
 */
import { and, count, eq, gte } from "drizzle-orm";
import { dayStartsAt, lagosDay } from "@contestly/shared";
import type { Tx } from "./client.js";
import { cornerParties, ledgerAccounts, ledgerEntries, type Party } from "./schema.js";
import { getPartyConfig } from "./config.js";
import { publicHostId } from "./host.js";
import { platformBrandId } from "./platformBrand.js";
import * as ledger from "./ledger.js";

export const HOSTING_COINS_TYPE = "hosting_coins";

/** Pay the host's coins for this party if it counted and they're under today's cap. The amount paid (0 when none). */
export async function payHostingCoins(tx: Tx, p: Party, now = new Date()): Promise<number> {
  const { hostingCoinsKobo, hostingCoinsPerDay } = await getPartyConfig(tx);
  if (hostingCoinsKobo <= 0) return 0;
  const [recorded] = await tx.select({ counts: cornerParties.counts }).from(cornerParties).where(eq(cornerParties.partyId, p.id));
  if (!recorded?.counts) return 0;
  const hostId = publicHostId(p);
  // Contestly (the platform brand) is never paid: its wallet is never used (decided 19 Dec 2026).
  if (p.brandId && p.brandId === (await platformBrandId(tx))) return 0;
  const [{ n }] = await tx.select({ n: count() }).from(ledgerEntries).innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
    .where(and(eq(ledgerAccounts.userId, hostId), eq(ledgerAccounts.kind, "bonus"), eq(ledgerEntries.type, HOSTING_COINS_TYPE), gte(ledgerEntries.createdAt, dayStartsAt(lagosDay(now)))));
  if (Number(n) >= hostingCoinsPerDay) return 0;
  const out = await ledger.post(tx, { userId: hostId, kind: "bonus", amountKobo: hostingCoinsKobo, type: HOSTING_COINS_TYPE, refType: "party", refId: p.id, idempotencyKey: `hosting_coins:${p.id}` });
  return out.replayed ? 0 : hostingCoinsKobo;
}
