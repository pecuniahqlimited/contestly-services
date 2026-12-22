/**
 * Carry the current app's push tokens over (roadmap row 11b, ADR 0018: "device_tokens with platform, install id and
 * permission state, so nudges reach people on day one"). The same store apps, so an old token still
 * reaches the phone, through the shell's Firebase project (contest-app-6aeb3, PUSH_FIREBASE_PROJECT_ID; not the sign-in one). Run it after scripts/migrate-legacy.ts has committed the accounts: it finds each
 * old account here by its ("supabase", old id) identity.
 *
 * Reads the restored old database (LEGACY_DATABASE_URL) in one read-only snapshot and writes the app's
 * (DATABASE_URL) in ONE transaction; a dry run (rolled back) unless --commit. Running it again changes nothing.
 *
 *   npx tsx scripts/migrate-legacy-devices.ts                 dry run, tokens seen in the last 90 days
 *   npx tsx scripts/migrate-legacy-devices.ts --days=30       a shorter window
 *   npx tsx scripts/migrate-legacy-devices.ts --commit        keep it
 *
 * What it writes: one device_tokens row per (account, install), with the old install id (or "legacy:<old row id>"
 * when it had none), platform, app version, permission and when it was last seen. It leaves out, and counts:
 *   - guests' tokens (no account) and accounts not imported, deleted, or a brand (nobody signs in as one);
 *   - tokens not seen within the window (long-dead phones; FCM would refuse them anyway);
 *   - a platform this app doesn't know;
 *   - anything the new app already has: the same token, or the same account and install. Someone who has opened
 *     the new app since the switch registered their phone themselves, and that row is newer.
 * A token on several old rows goes with the one seen last. When someone opens the new app, registerDevice() moves
 * their token to the new app's row, so a phone never gets the same push twice.
 * Notification preferences aren't carried: the old app kept none we map, so everyone starts with the defaults (on).
 */
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { and, eq, inArray, sql as dsql } from "drizzle-orm";
import { db, sql as appSql, deviceTokens, userIdentities, users, type Tx } from "@contestly/db";

const COMMIT = process.argv.includes("--commit");
const LEGACY_PROVIDER = "supabase";
const DEFAULT_DAYS = 90;
const DAY_MS = 86_400_000;
/** The app version recorded when the old row had none. */
export const LEGACY_APP_VERSION = "legacy";
const PLATFORMS = ["ios", "android", "web"] as const;
type Platform = (typeof PLATFORMS)[number];
type Permission = "granted" | "denied" | "prompt";

export class Stop extends Error {}
class DryRunDone extends Error {}

export interface OldDevice {
  id: string; user_id: string | null; token: string; platform: string | null; created_at: Date; last_seen_at: Date;
  install_id: string | null; app_version: string | null; notification_permission: string | null;
}
export interface Account { userId: string; isBrand: boolean; deleted: boolean }
export interface Existing { userId: string; installId: string; token: string | null }
export type DeviceRow = typeof deviceTokens.$inferInsert;

export interface Plan {
  rows: DeviceRow[];
  skipped: { guest: number; notImported: number; deletedOrBrand: number; stale: number; platform: number; duplicateToken: number; alreadyHere: number };
}

/** Parses --days=N (a positive integer), else the default. */
export function daysArg(argv: readonly string[]): number {
  const raw = argv.find((a) => a.startsWith("--days="))?.slice("--days=".length);
  if (raw === undefined) return DEFAULT_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Stop(`--days must be a positive whole number (got "${raw}")`);
  return n;
}

const platformOf = (p: string | null): Platform | null => {
  const v = (p ?? "").trim().toLowerCase();
  return (PLATFORMS as readonly string[]).includes(v) ? (v as Platform) : null;
};

/** The old app recorded the OS's answer loosely; a token with no answer was registered after a yes. */
export function permissionOf(p: string | null): Permission {
  const v = (p ?? "").trim().toLowerCase();
  if (v === "denied" || v === "blocked") return "denied";
  if (v.startsWith("prompt") || v === "default" || v === "not_determined" || v === "notdetermined") return "prompt";
  return "granted";
}

/** Pure: which old rows become device_tokens rows here, and why the rest don't. */
export function planDevices(old: readonly OldDevice[], accounts: ReadonlyMap<string, Account>, existing: readonly Existing[], cutoff: Date): Plan {
  const skipped: Plan["skipped"] = { guest: 0, notImported: 0, deletedOrBrand: 0, stale: 0, platform: 0, duplicateToken: 0, alreadyHere: 0 };
  const tokensHere = new Set(existing.flatMap((e) => (e.token ? [e.token] : [])));
  const installsHere = new Set(existing.map((e) => `${e.userId} ${e.installId}`));

  // Newest first, so the first row kept for a token or an install is the one seen last.
  const sorted = [...old].sort((a, b) => b.last_seen_at.getTime() - a.last_seen_at.getTime() || a.id.localeCompare(b.id));
  const seenTokens = new Set<string>();
  const seenInstalls = new Set<string>();
  const rows: DeviceRow[] = [];
  for (const d of sorted) {
    if (!d.user_id) { skipped.guest++; continue; }
    const account = accounts.get(d.user_id);
    if (!account) { skipped.notImported++; continue; }
    if (account.deleted || account.isBrand) { skipped.deletedOrBrand++; continue; }
    if (d.last_seen_at < cutoff) { skipped.stale++; continue; }
    const platform = platformOf(d.platform);
    if (!platform) { skipped.platform++; continue; }
    const token = d.token.trim();
    if (!token || seenTokens.has(token)) { skipped.duplicateToken++; continue; }
    const installId = d.install_id?.trim() || `legacy:${d.id}`;
    const install = `${account.userId} ${installId}`;
    if (tokensHere.has(token) || installsHere.has(install)) { skipped.alreadyHere++; continue; }
    if (seenInstalls.has(install)) { skipped.duplicateToken++; continue; }
    seenTokens.add(token);
    seenInstalls.add(install);
    rows.push({
      userId: account.userId, installId, platform, token,
      appVersion: d.app_version?.trim() || LEGACY_APP_VERSION,
      permission: permissionOf(d.notification_permission),
      lastSeenAt: d.last_seen_at, createdAt: d.created_at,
    });
  }
  return { rows, skipped };
}

async function readLegacy(l: postgres.TransactionSql) {
  const [{ name }] = await l`select current_database() as name`;
  const rows = await l<OldDevice[]>`
    select id, user_id, token, platform, created_at, last_seen_at, install_id, app_version, notification_permission
    from public.device_tokens`;
  return { name: name as string, rows };
}

const CHUNK = 1000;

export async function write(tx: Tx, old: readonly OldDevice[], days: number, now = new Date()): Promise<string> {
  const idents = await tx.select({ externalId: userIdentities.externalId, userId: userIdentities.userId, isBrand: users.isBrand, deletedAt: users.deletedAt })
    .from(userIdentities).innerJoin(users, eq(users.id, userIdentities.userId))
    .where(and(eq(userIdentities.provider, LEGACY_PROVIDER), dsql`${userIdentities.disabledAt} is null`));
  if (idents.length === 0) throw new Stop("no imported accounts here: run scripts/migrate-legacy.ts --commit first");
  const accounts = new Map(idents.map((i) => [i.externalId, { userId: i.userId, isBrand: i.isBrand, deleted: i.deletedAt !== null }]));
  const existing = await tx.select({ userId: deviceTokens.userId, installId: deviceTokens.installId, token: deviceTokens.token }).from(deviceTokens);

  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const { rows, skipped } = planDevices(old, accounts, existing, cutoff);
  for (let i = 0; i < rows.length; i += CHUNK) await tx.insert(deviceTokens).values(rows.slice(i, i + CHUNK));

  // Every planned row is there, with its token.
  let found = 0;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const tokens = rows.slice(i, i + CHUNK).map((r) => r.token!);
    const [{ n }] = await tx.select({ n: dsql<number>`count(*)::int` }).from(deviceTokens).where(inArray(deviceTokens.token, tokens));
    found += n;
  }
  if (found !== rows.length) throw new Stop(`expected ${rows.length} device rows, found ${found}`);

  const by = (k: keyof DeviceRow, v: string) => rows.filter((r) => r[k] === v).length;
  return [
    `devices: ${rows.length} carried (android ${by("platform", "android")}, ios ${by("platform", "ios")}, web ${by("platform", "web")}; permission granted ${by("permission", "granted")}, denied ${by("permission", "denied")}, prompt ${by("permission", "prompt")})`,
    `seen in the last ${days} days only (since ${cutoff.toISOString().slice(0, 10)})`,
    `skipped: ${skipped.stale} not seen since then, ${skipped.guest} guests' (no account), ${skipped.notImported} account not imported, ${skipped.deletedOrBrand} deleted or a brand, ${skipped.platform} unknown platform, ${skipped.duplicateToken} a token or install on a newer old row, ${skipped.alreadyHere} already registered in the new app`,
  ].join("\n");
}

async function main() {
  const days = daysArg(process.argv);
  const legacyUrl = process.env.LEGACY_DATABASE_URL;
  if (!legacyUrl) throw new Stop("set LEGACY_DATABASE_URL to the restored old database (…/legacy_app?sslmode=require)");
  const legacySql = postgres(legacyUrl, { max: 1, idle_timeout: 5 });
  try {
    const [{ db: appDb }] = await appSql`select current_database() as db`;
    const [{ db: legacyDb }] = await legacySql`select current_database() as db`;
    if (legacyDb === appDb) throw new Stop(`LEGACY_DATABASE_URL and DATABASE_URL are the same database (${appDb})`);
    const legacy = await legacySql.begin("isolation level repeatable read read only", (l) => readLegacy(l));
    console.log(`old database: ${legacy.name}: ${legacy.rows.length} device rows`);
    let summary = "";
    try {
      await db.transaction(async (tx) => {
        summary = await write(tx, legacy.rows, days);
        if (!COMMIT) throw new DryRunDone();
      });
      console.log(summary);
      console.log("\nCOMMITTED.");
    } catch (e) {
      if (!(e instanceof DryRunDone)) throw e;
      console.log(summary);
      console.log("\nDRY RUN OK: everything above was written and checked, then rolled back. Nothing was kept.\nRun again with --commit to keep it.");
    }
  } finally {
    await legacySql.end();
  }
}

// Run as a script; imported (the tests), it only exports its parts.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then(() => process.exit(0))
    .catch((e) => {
      if (e instanceof Stop) console.error(`\nSTOPPED, nothing written: ${e.message}`);
      else console.error(e);
      process.exit(1);
    });
}
