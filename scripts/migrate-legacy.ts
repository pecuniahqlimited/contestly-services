/**
 * Import the current app's accounts and cash into this app (roadmap row 11b, ADR 0018).
 *
 * Reads a restored copy of the old Supabase database (LEGACY_DATABASE_URL: a separate database, never the
 * app's) and writes to the app's database (DATABASE_URL), in ONE transaction: every account goes in and the
 * cash reconciles to the kobo, or nothing is written at all.
 *
 *   npm run migrate:legacy                      dry run: does the whole import, checks it, then rolls it back
 *   npm run migrate:legacy -- --commit          the same, and keeps it
 *   ... --attach-existing                       an old account whose email already has an account here joins
 *                                               that account (same verified email, same person) instead of
 *                                               stopping the run
 *
 * What it writes, per old account (auth.users, not deleted, not anonymous):
 *   - a users row: the email lowercased and verified, a handle from the old username (made valid and unique),
 *     the name, the old sign-up time; deactivated → banned; restricted → withdrawals frozen (play allowed);
 *     an active Supabase ban → a suspension until then; a chat ban still running → a chat timeout
 *   - identities: ("supabase", old id) always, which is also how a re-run knows the account is already here;
 *     ("google" | "apple", subject) where the old account had them
 *   - demographics (ADR 0018 §9): gender (undisclosed → prefer_not_to_say) and birth year, where the old profile has
 *     them; someone who answered either is marked asked (twice), so they aren't asked again. An account whose birth year
 *     makes them under 18 is imported like any other, listed in the report, and one holding cash raises a warning
 *     alert for an admin to decide (pay out, or freeze until 18)
 *   - its cash (profiles.withdrawable_points × 100 kobo) through ledger.journal(), from the platform's
 *     platform_funds account (scope "legacy_migration"), keyed migration:<old id>:cash. Bonus coins are not
 *     carried (ADR 0018).
 *
 * It stops, writing nothing, on anything it can't place for sure: a column it expects missing, two old
 * accounts with the same email, an email or Google/Apple subject already used here, cash that isn't whole
 * kobo or is negative, cash on an account it would skip, an unknown status, or totals that don't match.
 * Running it again after a commit changes nothing (every write is keyed).
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { and, eq, inArray, isNotNull, like, sql as dsql } from "drizzle-orm";
import { adminAlert, db, sql as appSql, ledger, users, userIdentities, ledgerEntries, ledgerAccounts, type Tx } from "@contestly/db";
import { DEMOGRAPHICS_MAX_ASKS, MAX_AGE_YEARS, ageStatus, type Gender } from "@contestly/shared/demographics";

const COMMIT = process.argv.includes("--commit");
const ATTACH_EXISTING = process.argv.includes("--attach-existing");
const FUNDING = { system: "platform_funds" as const, scope: "legacy_migration" };
const CASH_KEY = (legacyId: string) => `migration:${legacyId}:cash`;
const LEGACY_PROVIDER = "supabase";
const OAUTH = ["google", "apple"] as const;
const KNOWN_STATUSES = ["active", "restricted", "deactivated"] as const;
const HANDLE_MIN = 3, HANDLE_MAX = 20, NAME_MAX = 40;
const RESERVED_HANDLE_PREFIXES = ["guest_", "deleted_", "contestly"];
const CHUNK = 500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class Stop extends Error {}
class DryRunDone extends Error {}
const problems: string[] = [];
const stopIf = (cond: boolean, msg: string) => { if (cond) problems.push(msg); };
const sample = (ids: string[]) => `${ids.slice(0, 10).join(", ")}${ids.length > 10 ? ` … (+${ids.length - 10})` : ""}`;

interface Legacy {
  id: string; email: string | null; confirmedAt: Date | null; createdAt: Date; meta: Record<string, unknown> | null;
  bannedUntil: Date | null; username: string | null; status: string | null; chatBannedUntil: Date | null;
  displayName: string | null; cashKobo: number; gender: Gender | null; birthYear: number | null;
}

/** The old app's gender answers (case ignored); anything else isn't carried and is counted in the report. */
const GENDER_FROM_LEGACY: Record<string, Gender> = { male: "male", female: "female", undisclosed: "prefer_not_to_say" };
const notCarried = { gender: 0, birthYear: 0 };
function legacyGender(v: unknown): Gender | null {
  if (v == null || v === "") return null;
  const g = GENDER_FROM_LEGACY[String(v).trim().toLowerCase()];
  if (!g) notCarried.gender++;
  return g ?? null;
}
function legacyBirthYear(v: unknown, now = new Date()): number | null {
  if (v == null || v === "") return null;
  const y = Number(v), thisYear = now.getUTCFullYear();
  if (!Number.isInteger(y) || y > thisYear || y < thisYear - MAX_AGE_YEARS) { notCarried.birthYear++; return null; }
  return y;
}

// ---------- reading the old database ----------

async function columns(l: postgres.TransactionSql, schema: string, table: string): Promise<Set<string>> {
  const rows = await l`select column_name from information_schema.columns where table_schema = ${schema} and table_name = ${table}`;
  return new Set(rows.map((r) => r.column_name as string));
}

function requireColumns(cols: Set<string>, table: string, needed: string[]) {
  const missing = needed.filter((c) => !cols.has(c));
  if (missing.length) throw new Stop(`${table} is missing column(s) ${missing.join(", ")}; it has: ${[...cols].sort().join(", ")}`);
}

/** Points to whole kobo, exactly: refuses fractions of a kobo and negatives rather than rounding. */
function toKobo(text: string | null, id: string): number {
  if (text === null) return 0;
  const m = /^(-?)(\d+)(?:\.(\d*))?$/.exec(text.trim());
  if (!m) throw new Stop(`account ${id}: cash ${text} isn't a number`);
  if (m[3] && /[1-9]/.test(m[3])) throw new Stop(`account ${id}: cash ${text} kobo isn't whole`);
  const kobo = Number(m[2]);
  if (!Number.isSafeInteger(kobo)) throw new Stop(`account ${id}: cash ${text} kobo is too large`);
  if (m[1] === "-" && kobo !== 0) throw new Stop(`account ${id}: cash is negative (${text} kobo)`);
  return kobo;
}

async function readLegacy(l: postgres.TransactionSql) {
  const [{ db: name }] = await l`select current_database() as db`;
  const au = await columns(l, "auth", "users"), ai = await columns(l, "auth", "identities"), pr = await columns(l, "public", "profiles");
  requireColumns(au, "auth.users", ["id", "email", "created_at"]);
  requireColumns(ai, "auth.identities", ["user_id", "provider"]);
  requireColumns(pr, "public.profiles", ["id", "username", "withdrawable_points"]);
  // The old app's status column (active | restricted | deactivated): account_status in the export, status in older notes.
  const statusCol = ["account_status", "status"].find((c) => pr.has(c));
  if (!statusCol) throw new Stop(`public.profiles has no account_status or status column`);
  const opt = (cols: Set<string>, alias: string, col: string, as: string) => (cols.has(col) ? `${alias}.${col} as ${as}` : `null as ${as}`);
  const live = [au.has("deleted_at") ? "u.deleted_at is null" : "true", au.has("is_anonymous") ? "not coalesce(u.is_anonymous, false)" : "true"].join(" and ");

  const rows = await l.unsafe(`
    select u.id::text as id, u.email, ${opt(au, "u", "email_confirmed_at", "confirmed_at")}, u.created_at, u.raw_user_meta_data as meta,
           ${opt(au, "u", "banned_until", "banned_until")}, (${live}) as live,
           p.id is not null as has_profile, p.username, p.${statusCol}::text as status, ${opt(pr, "p", "chat_banned_until", "chat_banned_until")},
           ${opt(pr, "p", "display_name", "display_name")}, ${opt(pr, "p", "gender", "gender")},
           ${pr.has("birth_year") ? "p.birth_year::text as birth_year" : pr.has("year_of_birth") ? "p.year_of_birth::text as birth_year" : "null as birth_year"},
           (coalesce(p.withdrawable_points, 0) * 100)::text as cash_kobo
    from auth.users u left join public.profiles p on p.id = u.id
    order by u.created_at, u.id`);
  const idCol = ai.has("provider_id") ? "provider_id" : "identity_data->>'sub'";
  const idents = await l.unsafe(`select user_id::text as user_id, provider, ${idCol} as subject from auth.identities where provider in ('google', 'apple')`);
  // Every profile's cash, whoever it belongs to: what the import must add up to.
  const [total] = await l.unsafe(`select (coalesce(sum(withdrawable_points), 0) * 100)::text as kobo, count(*) filter (where withdrawable_points > 0)::int as holders from public.profiles`);
  const [orphans] = await l.unsafe(`select count(*)::int as n from public.profiles p where not exists (select 1 from auth.users u where u.id = p.id) and coalesce(p.withdrawable_points, 0) <> 0`);
  return { name, rows, idents, totalText: total.kobo as string, holders: total.holders as number, orphanCash: orphans.n as number, profileCols: pr };
}

// ---------- shaping ----------

const fold = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "");
function baseHandle(username: string | null, email: string | null): string {
  let h = fold(username ?? "").toLowerCase().replace(/[^a-z0-9_.]/g, "").replace(/^[._]+|[._]+$/g, "");
  if (h.length < HANDLE_MIN) h = fold(email?.split("@")[0] ?? "").toLowerCase().replace(/[^a-z0-9_.]/g, "").replace(/^[._]+|[._]+$/g, "");
  if (h.length < HANDLE_MIN) h = "player";
  if (RESERVED_HANDLE_PREFIXES.some((p) => h.startsWith(p))) h = `p_${h}`;
  return h.slice(0, HANDLE_MAX);
}
function uniqueHandle(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `_${n}`;
    const h = base.slice(0, HANDLE_MAX - suffix.length) + suffix;
    if (!taken.has(h)) return h;
  }
}
function displayName(r: Legacy, handle: string): string {
  const meta = r.meta ?? {};
  const pick = [r.displayName, meta.full_name, meta.name, r.username].find((v) => typeof v === "string" && v.trim().length > 0) as string | undefined;
  return (pick ?? handle).replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
}

// ---------- the import ----------

async function main() {
  const legacyUrl = process.env.LEGACY_DATABASE_URL;
  if (!legacyUrl) throw new Stop("set LEGACY_DATABASE_URL to the restored old database (e.g. …/legacy_app?sslmode=require)");
  const legacySql = postgres(legacyUrl, { max: 1, idle_timeout: 5 });
  try {
    const [{ db: appDb }] = await appSql`select current_database() as db`;
    const [{ db: legacyDb }] = await legacySql`select current_database() as db`;
    if (legacyDb === appDb) throw new Stop(`LEGACY_DATABASE_URL and DATABASE_URL are the same database (${appDb})`);
    // A consistent, read-only snapshot of the old database.
    const legacy = await legacySql.begin("isolation level repeatable read read only", (l) => readLegacy(l));
    await run(legacy);
  } finally {
    await legacySql.end();
  }
}

async function run(legacy: Awaited<ReturnType<typeof readLegacy>>) {
  console.log(`old database: ${legacy.name}, ${legacy.rows.length} auth users; ${legacy.holders} hold cash`);
  if (!legacy.profileCols.has("chat_banned_until")) console.log("note: profiles has no chat_banned_until; chat bans not carried");
  if (!legacy.profileCols.has("gender")) console.log("note: profiles has no gender; not carried");
  if (!legacy.profileCols.has("birth_year") && !legacy.profileCols.has("year_of_birth")) console.log("note: profiles has no birth_year or year_of_birth; not carried");

  // Who to import, and who to leave, from the old rows. Anything with cash we'd leave stops the run.
  const toImport: Legacy[] = [];
  const skipped = { deleted: 0, noEmail: 0, badEmail: 0, noProfile: 0 };
  const cashLeft: string[] = [], badStatus = new Map<string, number>();
  for (const r of legacy.rows) {
    const cashKobo = toKobo(r.cash_kobo, r.id);
    const email = typeof r.email === "string" ? r.email.trim().toLowerCase() : null;
    const why = !r.live ? "deleted" : !email ? "noEmail" : !EMAIL_RE.test(email) ? "badEmail" : !r.has_profile ? "noProfile" : null;
    if (why) { skipped[why]++; if (cashKobo > 0) cashLeft.push(r.id); continue; }
    if (!KNOWN_STATUSES.includes(r.status)) badStatus.set(String(r.status), (badStatus.get(String(r.status)) ?? 0) + 1);
    toImport.push({ id: r.id, email, confirmedAt: r.confirmed_at, createdAt: r.created_at, meta: r.meta, bannedUntil: r.banned_until, username: r.username, status: r.status, chatBannedUntil: r.chat_banned_until, displayName: r.display_name, cashKobo, gender: legacyGender(r.gender), birthYear: legacyBirthYear(r.birth_year) });
  }
  stopIf(cashLeft.length > 0, `${cashLeft.length} account(s) with cash would be skipped (deleted, anonymous, no or bad email, no profile): ${sample(cashLeft)}`);
  stopIf(badStatus.size > 0, `unknown profile status(es): ${[...badStatus].map(([s, n]) => `${s} (${n})`).join(", ")}`);
  stopIf(legacy.orphanCash > 0, `${legacy.orphanCash} profile(s) with cash have no auth user`);

  const byEmail = new Map<string, string[]>();
  for (const r of toImport) byEmail.set(r.email!, [...(byEmail.get(r.email!) ?? []), r.id]);
  const dupEmails = [...byEmail.values()].filter((ids) => ids.length > 1);
  stopIf(dupEmails.length > 0, `${dupEmails.length} email(s) shared by more than one old account (case ignored), e.g. accounts ${sample(dupEmails.flat())}`);

  const oauthByLegacy = new Map<string, { provider: string; subject: string }[]>();
  const seenSubject = new Map<string, string>();
  for (const i of legacy.idents) {
    if (!i.subject) { problems.push(`old account ${i.user_id} has a ${i.provider} identity with no subject`); continue; }
    const k = `${i.provider}:${i.subject}`;
    if (seenSubject.has(k) && seenSubject.get(k) !== i.user_id) problems.push(`${i.provider} subject shared by old accounts ${seenSubject.get(k)} and ${i.user_id}`);
    seenSubject.set(k, i.user_id);
    oauthByLegacy.set(i.user_id, [...(oauthByLegacy.get(i.user_id) ?? []), { provider: i.provider, subject: i.subject }]);
  }

  const totalKobo = toKobo(legacy.totalText, "all profiles together");
  console.log(`cash in the old database: ₦${(totalKobo / 100).toLocaleString()}`);
  const importedCash = toImport.reduce((a, r) => a + r.cashKobo, 0);
  stopIf(importedCash !== totalKobo, `cash to import ${importedCash} kobo ≠ the old total ${totalKobo} kobo`);
  console.log(`to import: ${toImport.length}; left out (no cash): deleted/anonymous ${skipped.deleted}, no email ${skipped.noEmail}, bad email ${skipped.badEmail}, no profile ${skipped.noProfile}`);
  if (problems.length) throw new Stop("");

  let summary = "";
  try {
    await db.transaction(async (tx) => {
      summary = await write(tx, toImport, oauthByLegacy);
      await reconcile(tx, toImport, totalKobo);
      if (!COMMIT) throw new DryRunDone();
    });
    console.log(summary);
    console.log(`\nCOMMITTED. Reconciled: ₦${(totalKobo / 100).toLocaleString()} to the kobo.`);
  } catch (e) {
    if (!(e instanceof DryRunDone)) throw e;
    console.log(summary);
    console.log(`\nDRY RUN OK: everything above was written, checked and reconciled (₦${(totalKobo / 100).toLocaleString()} to the kobo), then rolled back. Nothing was kept.\nRun again with --commit to keep it.`);
  }
}

async function write(tx: Tx, toImport: Legacy[], oauthByLegacy: Map<string, { provider: string; subject: string }[]>): Promise<string> {
  // What's here already: handles, emails, live identities.
  const existing = await tx.select({ id: users.id, handle: users.handle, email: users.email, isBrand: users.isBrand, isSystem: users.isSystem, isGuest: users.isGuest, isAdmin: users.isAdmin }).from(users);
  const taken = new Set(existing.map((u) => u.handle));
  const userByEmail = new Map(existing.filter((u) => u.email).map((u) => [u.email!, u]));
  const idents = await tx.select({ provider: userIdentities.provider, externalId: userIdentities.externalId, userId: userIdentities.userId })
    .from(userIdentities).where(and(inArray(userIdentities.provider, [LEGACY_PROVIDER, ...OAUTH]), dsql`${userIdentities.disabledAt} is null`));
  const identOwner = new Map(idents.map((i) => [`${i.provider}:${i.externalId}`, i.userId]));

  const now = new Date();
  const target = new Map<string, string>(); // old id → user id here
  const newRows: (typeof users.$inferInsert)[] = [];
  const counts = { alreadyHere: 0, attached: 0, created: 0, banned: 0, suspended: 0, frozen: 0, chatTimeout: 0, renamed: 0 };
  const clash: string[] = [], adminBans: string[] = [];
  const attachedStanding: { id: string; set: Partial<typeof users.$inferInsert> }[] = [];
  const attachedIds = new Set<string>();
  /** Gender and birth year as the old app had them; anyone who answered either isn't asked again (ADR 0018 §9). */
  const demographicsOf = (r: Legacy) => ({
    gender: r.gender, birthYear: r.birthYear, demographicsAskedCount: r.gender || r.birthYear != null ? DEMOGRAPHICS_MAX_ASKS : 0,
  });
  /** The old account's standing here: deactivated → banned, an active Supabase ban → suspended, restricted → withdrawals frozen, a running chat ban → a chat timeout. */
  const standingOf = (r: Legacy) => {
    const deactivated = r.status === "deactivated";
    const suspended = !deactivated && !!r.bannedUntil && r.bannedUntil > now;
    const chatTimeout = r.chatBannedUntil && r.chatBannedUntil > now ? r.chatBannedUntil : null;
    if (deactivated) counts.banned++;
    if (suspended) counts.suspended++;
    if (r.status === "restricted") counts.frozen++;
    if (chatTimeout) counts.chatTimeout++;
    return {
      bannedAt: deactivated || suspended ? now : null, bannedUntil: suspended ? r.bannedUntil : null,
      banReason: deactivated ? "Deactivated in the old app (migration)" : suspended ? "Suspended in the old app (migration)" : null,
      withdrawalsFrozenAt: r.status === "restricted" ? now : null, chatTimeoutUntil: chatTimeout,
    };
  };

  for (const r of toImport) {
    const already = identOwner.get(`${LEGACY_PROVIDER}:${r.id}`);
    if (already) { target.set(r.id, already); counts.alreadyHere++; continue; }
    const same = userByEmail.get(r.email!);
    if (same) {
      if (!ATTACH_EXISTING || same.isBrand || same.isSystem || same.isGuest) { clash.push(r.id); continue; }
      // Joined to an account here: the old standing comes along too, adding to what's there, never clearing it.
      const st = standingOf(r);
      if (st.bannedAt && same.isAdmin) adminBans.push(r.id);
      const set = Object.fromEntries(Object.entries(st).filter(([, v]) => v !== null));
      if (Object.keys(set).length) attachedStanding.push({ id: same.id, set });
      target.set(r.id, same.id); attachedIds.add(r.id); counts.attached++; continue;
    }
    const base = baseHandle(r.username, r.email), handle = uniqueHandle(base, taken);
    taken.add(handle);
    if (handle !== (r.username ?? "").toLowerCase()) counts.renamed++;
    const id = randomUUID();
    newRows.push({ id, handle, displayName: displayName(r, handle), email: r.email, emailVerifiedAt: r.confirmedAt ?? now, createdAt: r.createdAt, ...standingOf(r), ...demographicsOf(r) });
    target.set(r.id, id); counts.created++;
  }
  if (clash.length) throw new Stop(`${clash.length} old account(s) have an email that already has an account here (rerun with --attach-existing to join them, if those are the same people; never a brand, guest or system account): ${sample(clash)}`);

  if (adminBans.length) throw new Stop(`${adminBans.length} old account(s) were deactivated or banned, and their email belongs to an admin here; the import won't ban an admin. Sort these out by hand first: ${sample(adminBans)}`);

  for (let i = 0; i < newRows.length; i += CHUNK) await tx.insert(users).values(newRows.slice(i, i + CHUNK));
  for (const a of attachedStanding) await tx.update(users).set(a.set).where(eq(users.id, a.id));
  // Joined accounts take the old answers only where they have none of their own.
  for (const r of toImport) {
    if (!attachedIds.has(r.id) || (!r.gender && r.birthYear == null)) continue;
    await tx.update(users).set({
      gender: dsql`coalesce(${users.gender}, ${r.gender})`, birthYear: dsql`coalesce(${users.birthYear}, ${r.birthYear})`,
      demographicsAskedCount: DEMOGRAPHICS_MAX_ASKS,
    }).where(eq(users.id, target.get(r.id)!));
  }

  // Identities: the old id, then Google/Apple. A subject already live on another account stops the run.
  const identRows: (typeof userIdentities.$inferInsert)[] = [];
  const identClash: string[] = [];
  for (const r of toImport) {
    const userId = target.get(r.id)!;
    for (const { provider, subject } of [{ provider: LEGACY_PROVIDER, subject: r.id }, ...(oauthByLegacy.get(r.id) ?? [])]) {
      const owner = identOwner.get(`${provider}:${subject}`);
      if (owner === userId) continue;
      if (owner) { identClash.push(`${provider} of ${r.id}`); continue; }
      identRows.push({ provider, externalId: subject, userId, createdAt: r.createdAt });
    }
  }
  if (identClash.length) throw new Stop(`${identClash.length} Google/Apple sign-in(s) already belong to another account here: ${sample(identClash)}`);
  for (let i = 0; i < identRows.length; i += CHUNK) await tx.insert(userIdentities).values(identRows.slice(i, i + CHUNK));

  // Cash, one journal per holder, through the one money path. A replay with the same amount is a no-op;
  // a different amount (the old balance changed since a committed run) throws IdempotencyConflict.
  let journals = 0, replays = 0;
  for (const r of toImport) {
    if (r.cashKobo === 0) continue;
    const out = await ledger.journal(tx, {
      legs: [{ account: { userId: target.get(r.id)!, kind: "cash" }, amountKobo: r.cashKobo }, { account: FUNDING, amountKobo: -r.cashKobo }],
      type: "migration_opening", refType: "legacy_account", refId: r.id, idempotencyKey: CASH_KEY(r.id),
    });
    out.replayed ? replays++ : journals++;
  }

  // Under 18 by birth year (ADR 0018 §9): imported like any other and listed here; cash held is carried, and an
  // admin decides each one (pay out, or freeze until 18), raised as a warning alert in this transaction.
  const minors = toImport.filter((r) => r.birthYear != null && ageStatus({ birthYear: r.birthYear }, now) === "minor");
  for (const r of minors.filter((m) => m.cashKobo > 0)) {
    const userId = target.get(r.id)!;
    await adminAlert({
      kind: "migration.minor_with_cash", severity: "warning", subject: "An imported account under 18 holds cash: decide (pay out, or freeze until 18)",
      details: { legacyId: r.id, birthYear: r.birthYear, cashKobo: r.cashKobo }, dedupeKey: `migration_minor_cash:${r.id}`, refType: "user", refId: userId, dedupeWindowSeconds: 365 * 24 * 3600,
    }, tx);
  }
  const withAnswers = toImport.filter((r) => r.gender || r.birthYear != null).length;

  return [
    `demographics: ${withAnswers} with gender or birth year (not asked again); not carried (unrecognised): gender ${notCarried.gender}, birth year ${notCarried.birthYear}`,
    `under 18 by birth year (flagged for admin review): ${minors.length}; holding cash, each raised as an alert: ${minors.filter((m) => m.cashKobo > 0).length}`,
    ...minors.map((m) => `  under 18: old ${m.id} → ${target.get(m.id)} (born ${m.birthYear}, cash ₦${(m.cashKobo / 100).toLocaleString()})`),
    `accounts: ${counts.created} created, ${counts.attached} joined to an existing account, ${counts.alreadyHere} already imported`,
    `handles changed to fit the rules or avoid a clash: ${counts.renamed}`,
    `banned (deactivated): ${counts.banned}; suspended: ${counts.suspended}; withdrawals frozen (restricted): ${counts.frozen}; chat timeouts: ${counts.chatTimeout}`,
    `identities added: ${identRows.length}`,
    `cash journals: ${journals} written, ${replays} already there`,
  ].join("\n");
}

/** Inside the same transaction: every holder has exactly its cash, and the totals match, or it all rolls back. */
async function reconcile(tx: Tx, toImport: Legacy[], totalKobo: number) {
  const entries = await tx.select({ refId: ledgerEntries.refId, amount: ledgerEntries.amountKobo, kind: ledgerAccounts.kind })
    .from(ledgerEntries).innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
    .where(and(like(ledgerEntries.idempotencyKey, "migration:%:cash"), eq(ledgerAccounts.kind, "cash"), isNotNull(ledgerEntries.refId)));
  const got = new Map<string, number>();
  for (const e of entries) got.set(e.refId!, (got.get(e.refId!) ?? 0) + Number(e.amount));
  const wrong = toImport.filter((r) => (got.get(r.id) ?? 0) !== r.cashKobo).map((r) => r.id);
  if (wrong.length) throw new Stop(`reconciliation: ${wrong.length} account(s) don't hold exactly their old cash: ${sample(wrong)}`);
  const sum = [...got.values()].reduce((a, b) => a + b, 0);
  if (sum !== totalKobo) throw new Stop(`reconciliation: imported cash ${sum} kobo ≠ the old total ${totalKobo} kobo`);
  const treasury = await ledger.treasuryUserId(tx);
  const [fund] = await tx.select({ balance: ledgerAccounts.balanceKobo }).from(ledgerAccounts)
    .where(and(eq(ledgerAccounts.userId, treasury), eq(ledgerAccounts.kind, FUNDING.system), eq(ledgerAccounts.scope, FUNDING.scope)));
  if (Number(fund?.balance ?? 0) !== -totalKobo) throw new Stop(`reconciliation: the migration funding account is ${fund?.balance ?? 0}, expected ${-totalKobo}`);
}

try {
  await main();
  await appSql.end();
} catch (e) {
  await appSql.end({ timeout: 5 });
  if (e instanceof Stop) {
    console.error("\nSTOPPED, nothing written:");
    for (const p of problems) console.error(` - ${p}`);
    if (e.message) console.error(` - ${e.message}`);
  } else {
    console.error("\nFAILED, nothing written (the transaction rolled back):", e);
  }
  process.exit(1);
}
