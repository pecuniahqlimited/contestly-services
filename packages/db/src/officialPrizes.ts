/**
 * Contestly's prizes are platform money (decided 19 Dec 2026). A cash prize party hosted as the platform brand is
 * funded at publish from the platform's prize_funding account, scope official_parties, into the party's pot under
 * the same key a host's hold uses (party_fund:<id>), so settlement pays it out by place as for any host, and a
 * cancel's release puts it back where it came from. The brand's own wallet is never used, and there's no platform
 * fee (it would be the platform paying itself).
 *
 * Two limits, app_config "official_prizes", set by super admins only: the most one party's prize may be, and a
 * budget per Africa/Lagos month. Spend is the prizes of the month's Contestly parties that weren't cancelled.
 * Funding checks both under one advisory lock, so two publishes can't both fit into the last of the budget.
 */
import { and, desc, eq, gte, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  DEFAULT_OFFICIAL_PRIZES, OFFICIAL_BUDGET_ALERT_SHARE, OFFICIAL_PRIZE_OVER_LIMIT, lagosMonth, officialPrizesConfigSchema, type OfficialPrizesConfig,
} from "@contestly/shared/adminRoles";
import { db, type Tx } from "./client.js";
import { appConfig, parties, users, type Party } from "./schema.js";
import { journal, type AccountRef } from "./ledger.js";
import { adminAlert } from "./alerts.js";
import { platformBrandId } from "./platformBrand.js";

type Conn = Tx | typeof db;
const KEY = "official_prizes";
const storedSchema = officialPrizesConfigSchema.extend({ version: z.number().int().min(0).default(0) });
export type OfficialPrizesStored = z.infer<typeof storedSchema>;

/** Where Contestly's cash prizes come from. */
export const OFFICIAL_FUNDING: AccountRef = { system: "prize_funding", scope: "official_parties" };

export async function getOfficialPrizesConfig(conn: Conn = db): Promise<OfficialPrizesStored> {
  const [row] = await conn.select().from(appConfig).where(eq(appConfig.key, KEY));
  return storedSchema.parse({ ...DEFAULT_OFFICIAL_PRIZES, ...(row?.value as object | undefined) });
}

/** A new version of the limits (the caller logs it, in this transaction). */
export async function setOfficialPrizesConfig(tx: Tx, config: OfficialPrizesConfig): Promise<OfficialPrizesStored> {
  const before = await getOfficialPrizesConfig(tx);
  const value = storedSchema.parse({ ...config, version: before.version + 1 });
  await tx.insert(appConfig).values({ key: KEY, value }).onConflictDoUpdate({ target: appConfig.key, set: { value, updatedAt: new Date() } });
  return value;
}

/** Contestly's cash prize parties made in this Lagos month and not cancelled. */
function monthParties(brandId: string, at: Date) {
  const { start, end } = lagosMonth(at);
  return and(eq(parties.brandId, brandId), eq(parties.funding, "host"), eq(parties.prizeKind, "cash"), ne(parties.status, "cancelled"), gte(parties.createdAt, start), lt(parties.createdAt, end));
}

export async function officialSpendKobo(conn: Conn, brandId: string, at = new Date()): Promise<number> {
  const [{ n }] = await conn.select({ n: sql<number>`coalesce(sum(${parties.hostPoolKobo}), 0)::bigint` }).from(parties).where(monthParties(brandId, at));
  return Number(n);
}

/**
 * Fund a Contestly prize party at publish, in its transaction (the party row just written): both limits checked
 * under the lock, refused with 403 official_prize_over_limit { limit, leftKobo }; then platform money into the pot,
 * and a warning alert the first time the month's spend reaches 80% of its budget.
 */
export async function fundOfficialPrize(tx: Tx, p: Pick<Party, "id" | "brandId" | "hostPoolKobo" | "createdAt">): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('official_prizes'))`);
  const cfg = await getOfficialPrizesConfig(tx);
  const over = (limit: "per_party" | "monthly", leftKobo: number) =>
    Object.assign(new Error(OFFICIAL_PRIZE_OVER_LIMIT), { statusCode: 403, details: { limit, leftKobo: Math.max(0, leftKobo) } });
  if (p.hostPoolKobo > cfg.maxPrizePerPartyKobo) throw over("per_party", cfg.maxPrizePerPartyKobo);
  // This party is already written (and not cancelled), so the month's spend includes it.
  const spent = await officialSpendKobo(tx, p.brandId!, p.createdAt);
  if (spent > cfg.monthlyBudgetKobo) throw over("monthly", cfg.monthlyBudgetKobo - (spent - p.hostPoolKobo));
  await journal(tx, {
    type: "party_fund", refType: "party", refId: p.id, idempotencyKey: `party_fund:${p.id}`,
    legs: [{ account: OFFICIAL_FUNDING, amountKobo: -p.hostPoolKobo }, { account: { system: "party_pot", scope: p.id }, amountKobo: p.hostPoolKobo }],
  });
  if (cfg.monthlyBudgetKobo > 0 && spent >= cfg.monthlyBudgetKobo * OFFICIAL_BUDGET_ALERT_SHARE) {
    const { month } = lagosMonth(p.createdAt);
    await adminAlert({
      kind: "official_prizes.budget", severity: "warning", subject: `Contestly's prize budget for ${month} is ${Math.floor((spent / cfg.monthlyBudgetKobo) * 100)}% spent`,
      details: { month, spentKobo: spent, budgetKobo: cfg.monthlyBudgetKobo, partyId: p.id },
      dedupeKey: `official_prizes_budget:${month}`, dedupeWindowSeconds: 32 * 24 * 3600, refType: "party", refId: p.id,
    }, tx);
  }
}

/** For the builder acting as Contestly (GET /parties/limits): the per-party limit and what's left of this month's budget. */
export async function officialAllowance(brandId: string, at = new Date()) {
  const cfg = await getOfficialPrizesConfig();
  const spent = await officialSpendKobo(db, brandId, at);
  return { maxPrizePerPartyKobo: cfg.maxPrizePerPartyKobo, leftKobo: Math.max(0, cfg.monthlyBudgetKobo - spent) };
}

/** GET /admin/official-prizes: the limits, this month's spend and what's left, and each party funded this month. */
export async function officialPrizesView(at = new Date()) {
  const cfg = await getOfficialPrizesConfig();
  const brandId = await platformBrandId(db);
  const { month, start, end } = lagosMonth(at);
  const spentKobo = brandId ? await officialSpendKobo(db, brandId, at) : 0;
  const rows = brandId ? await db.select({ p: parties, by: { id: users.id, handle: users.handle, displayName: users.displayName } }).from(parties)
    .innerJoin(users, eq(users.id, parties.createdByUserId))
    .where(and(eq(parties.brandId, brandId), eq(parties.funding, "host"), eq(parties.prizeKind, "cash"), gte(parties.createdAt, start), lt(parties.createdAt, end)))
    .orderBy(desc(parties.createdAt)) : [];
  const { version, ...config } = cfg;
  return {
    config, version, month, spentKobo, leftKobo: Math.max(0, cfg.monthlyBudgetKobo - spentKobo),
    parties: rows.map(({ p, by }) => ({ id: p.id, title: p.title, status: p.status, prizeKobo: p.hostPoolKobo, createdAt: p.createdAt.toISOString(), publishedBy: by })),
  };
}
