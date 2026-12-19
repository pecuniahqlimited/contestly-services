/**
 * Carry the current app's corners over (roadmap row 11b, ADR 0018: "all 29 carry over unlocked, with their
 * follows"). Run it after scripts/migrate-legacy.ts has committed the accounts: it finds each old account here
 * by its ("supabase", old id) identity.
 *
 * Reads the restored old database (LEGACY_DATABASE_URL) in one read-only snapshot and writes the app's
 * (DATABASE_URL) in ONE transaction; a dry run (rolled back) unless --commit. Every row keeps its old id or
 * its natural key, so running it again changes nothing.
 *
 *   npx tsx scripts/migrate-legacy-corners.ts            dry run
 *   npx tsx scripts/migrate-legacy-corners.ts --commit   keep it
 *
 * What it writes:
 *   - one corner per owner, unlocked and marked granted ("Carried over from the old app"), with the old id,
 *     name, bio, creation time, the nearest colour from CORNER_COLORS and a lane where the old free-text lane
 *     names one of the offered lanes (the lanes config; else none). An official corner there arrives with the official
 *     tick here, logged as the system with the reason "official in the current app" (19 Dec 2026).
 *     The Arena (slug "arena", the retired Payout Challenge's corner) isn't carried, nor its follows and posts;
 *     the report lists it. The unlock celebration counts as seen: they've had a corner for a while.
 *     An owner with more than one old corner keeps the one with the most follows (official first, then the
 *     oldest); the others' follows and posts join it.
 *   - follows (a muted follow → party alerts off), never the owner following their own corner
 *   - the host's text posts (kind "text"), not deleted; hidden ones stay hidden. Party, result, dare, contest,
 *     take and teaser posts were the old app's own cards and aren't carried. No feed events: old posts don't
 *     land in feeds as new.
 *   - reactions on those posts, only the emojis this app has (CORNER_REACTIONS)
 *
 * Old parties aren't carried (ADR 0018: no history), so no old party's category has anywhere to land.
 *
 * It skips (and counts) anything whose person isn't here (not imported). It stops, writing nothing, if an
 * owner already has a different corner here, or the totals written don't match what it planned.
 */
import { pathToFileURL } from "node:url";
import postgres from "postgres";
import { and, eq, inArray, sql as dsql } from "drizzle-orm";
import { db, sql as appSql, corners, follows, cornerPosts, cornerPostReactions, userIdentities, offeredLaneNames, recordAdminAction, systemActorId, type Tx } from "@contestly/db";
import { CORNER_COLORS, CORNER_REACTIONS, type CornerColor } from "@contestly/shared";

const COMMIT = process.argv.includes("--commit");
const LEGACY_PROVIDER = "supabase";
const GRANT_REASON = "Carried over from the old app (migration)";
export const OFFICIAL_REASON = "official in the current app";
/** Old corners left behind, by slug: The Arena was the retired Payout Challenge's corner. */
export const NOT_CARRIED = new Map([["arena", "The Arena: the retired Payout Challenge's corner"]]);
const NAME_MAX = 40, BIO_MAX = 280, POST_MAX = 5000;

export class Stop extends Error {}
class DryRunDone extends Error {}

export interface OldCorner { id: string; slug: string; owner_id: string; display_name: string | null; lane: string | null; bio: string | null; accent: string | null; is_official: boolean; created_at: Date }
export interface OldFollow { corner_id: string; user_id: string; created_at: Date; muted: boolean | null }
export interface OldPost { id: string; corner_id: string; author_id: string; body: string | null; created_at: Date; hidden_at: Date | null }
export interface OldReaction { post_id: string; user_id: string; emoji: string; created_at: Date }

async function readLegacy(l: postgres.TransactionSql): Promise<Legacy> {
  const [{ name }] = await l`select current_database() as name`;
  const cornersRows = await l<OldCorner[]>`select id, slug, owner_id, display_name, lane, bio, accent, coalesce(is_official, false) as is_official, created_at from public.corners`;
  const followRows = await l<OldFollow[]>`select corner_id, user_id, created_at, muted from public.corner_follows`;
  const postRows = await l<OldPost[]>`select id, corner_id, author_id, body, created_at, hidden_at from public.corner_posts where kind = 'text' and deleted_at is null`;
  const reactionRows = await l<OldReaction[]>`
    select r.post_id, r.user_id, r.emoji, r.created_at from public.corner_post_reactions r
    join public.corner_posts p on p.id = r.post_id where p.kind = 'text' and p.deleted_at is null`;
  return { name: name as string, cornersRows, followRows, postRows, reactionRows };
}

// ---------- shaping ----------

/** The first of the offered lanes the old free-text lane names (earliest in the text), or null. */
export function laneOf(text: string | null, lanes: readonly string[]): string | null {
  if (!text) return null;
  const t = text.toLowerCase();
  let best: { lane: string; at: number } | null = null;
  for (const lane of lanes) {
    const at = t.indexOf(lane.toLowerCase());
    if (at >= 0 && (!best || at < best.at)) best = { lane, at };
  }
  return best?.lane ?? null;
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
/** The palette colour nearest the old accent (plain RGB distance); the default when it isn't a #rrggbb. */
export function colorOf(accent: string | null): CornerColor {
  if (!accent || !/^#[0-9a-f]{6}$/i.test(accent)) return CORNER_COLORS[0];
  const [r, g, b] = rgb(accent);
  let best: CornerColor = CORNER_COLORS[0], bestD = Infinity;
  for (const c of CORNER_COLORS) {
    const [r2, g2, b2] = rgb(c);
    const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
    if (d < bestD) { best = c; bestD = d; }
  }
  return best;
}

const clip = (s: string | null, max: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length ? t.slice(0, max) : null;
};

// ---------- the import ----------

async function main() {
  const legacyUrl = process.env.LEGACY_DATABASE_URL;
  if (!legacyUrl) throw new Stop("set LEGACY_DATABASE_URL to the restored old database (…/legacy_app?sslmode=require)");
  const legacySql = postgres(legacyUrl, { max: 1, idle_timeout: 5 });
  try {
    const [{ db: appDb }] = await appSql`select current_database() as db`;
    const [{ db: legacyDb }] = await legacySql`select current_database() as db`;
    if (legacyDb === appDb) throw new Stop(`LEGACY_DATABASE_URL and DATABASE_URL are the same database (${appDb})`);
    const legacy = await legacySql.begin("isolation level repeatable read read only", (l) => readLegacy(l));
    await run(legacy);
  } finally {
    await legacySql.end();
  }
}

async function run(legacy: Legacy) {
  console.log(`old database: ${legacy.name}: ${legacy.cornersRows.length} corners, ${legacy.followRows.length} follows, ${legacy.postRows.length} text posts, ${legacy.reactionRows.length} reactions on them`);
  let summary = "";
  try {
    await db.transaction(async (tx) => {
      summary = await write(tx, legacy);
      if (!COMMIT) throw new DryRunDone();
    });
    console.log(summary);
    console.log("\nCOMMITTED.");
  } catch (e) {
    if (!(e instanceof DryRunDone)) throw e;
    console.log(summary);
    console.log("\nDRY RUN OK: everything above was written and checked, then rolled back. Nothing was kept.\nRun again with --commit to keep it.");
  }
}

/** What the old database holds, as read in one snapshot. */
export interface Legacy { name: string; cornersRows: OldCorner[]; followRows: OldFollow[]; postRows: OldPost[]; reactionRows: OldReaction[] }

export async function write(tx: Tx, legacyAll: Legacy): Promise<string> {
  // Corners not carried go first, with their follows, posts and reactions.
  const left = legacyAll.cornersRows.filter((c) => NOT_CARRIED.has(c.slug));
  const leftIds = new Set(left.map((c) => c.id));
  const leftPosts = new Set(legacyAll.postRows.filter((p) => leftIds.has(p.corner_id)).map((p) => p.id));
  const legacy: Legacy = {
    ...legacyAll,
    cornersRows: legacyAll.cornersRows.filter((c) => !leftIds.has(c.id)),
    followRows: legacyAll.followRows.filter((f) => !leftIds.has(f.corner_id)),
    postRows: legacyAll.postRows.filter((p) => !leftIds.has(p.corner_id)),
    reactionRows: legacyAll.reactionRows.filter((r) => !leftPosts.has(r.post_id)),
  };
  const lanes = await offeredLaneNames(tx);
  // Old account id → account here.
  const idents = await tx.select({ externalId: userIdentities.externalId, userId: userIdentities.userId }).from(userIdentities)
    .where(and(eq(userIdentities.provider, LEGACY_PROVIDER), dsql`${userIdentities.disabledAt} is null`));
  const here = new Map(idents.map((i) => [i.externalId, i.userId]));
  if (here.size === 0) throw new Stop("no imported accounts here: run scripts/migrate-legacy.ts --commit first");

  const skipped = { ownerMissing: [] as string[], followerMissing: 0, ownFollow: 0, authorMissing: 0, notByOwner: 0, emptyPost: 0, reactorMissing: 0, otherEmoji: 0 };
  const notes: string[] = [];

  // One corner per owner: the one with the most follows, official first, then the oldest.
  const followCount = new Map<string, number>();
  for (const f of legacy.followRows) followCount.set(f.corner_id, (followCount.get(f.corner_id) ?? 0) + 1);
  const byOwner = new Map<string, OldCorner[]>();
  for (const c of legacy.cornersRows) byOwner.set(c.owner_id, [...(byOwner.get(c.owner_id) ?? []), c]);
  const keptFor = new Map<string, OldCorner>(); // old corner id → the corner it lands in
  for (const [, list] of byOwner) {
    list.sort((a, b) => (followCount.get(b.id) ?? 0) - (followCount.get(a.id) ?? 0) || Number(b.is_official) - Number(a.is_official) || a.created_at.getTime() - b.created_at.getTime());
    for (const c of list) keptFor.set(c.id, list[0]);
    if (list.length > 1) notes.push(`owner ${list[0].owner_id} had ${list.length} corners: kept "${list[0].slug}", merged ${list.slice(1).map((c) => `"${c.slug}" (${followCount.get(c.id) ?? 0} follows)`).join(", ")}`);
  }

  const now = new Date();
  const kept = [...new Map([...keptFor.values()].map((c) => [c.id, c])).values()];
  const ownerHere = new Map<string, string>(); // kept corner id → owner's account here
  const cornerRows: (typeof corners.$inferInsert)[] = [];
  const existing = await tx.select({ id: corners.id, ownerUserId: corners.ownerUserId }).from(corners);
  const existingById = new Map(existing.map((c) => [c.id, c.ownerUserId]));
  const existingByOwner = new Map(existing.map((c) => [c.ownerUserId, c.id]));
  const conflicts: string[] = [];
  let alreadyHere = 0;
  const laneMisses: string[] = [];
  for (const c of kept) {
    const owner = here.get(c.owner_id);
    if (!owner) { skipped.ownerMissing.push(c.slug); continue; }
    ownerHere.set(c.id, owner);
    if (existingById.has(c.id)) { alreadyHere++; continue; }
    const other = existingByOwner.get(owner);
    if (other) { conflicts.push(`"${c.slug}" (owner already has corner ${other})`); continue; }
    const lane = laneOf(c.lane, lanes);
    if (!lane && c.lane) laneMisses.push(c.lane);
    cornerRows.push({
      id: c.id, ownerUserId: owner, name: clip(c.display_name, NAME_MAX) ?? clip(c.slug, NAME_MAX)!, bio: clip(c.bio, BIO_MAX),
      lane, laneChosenAt: lane ? now : null, color: colorOf(c.accent),
      status: "unlocked", level: 1, unlockedAt: now, celebrationSeenAt: now,
      grantedAt: now, grantedReason: GRANT_REASON, createdAt: c.created_at, official: c.is_official,
    });
  }
  if (conflicts.length) throw new Stop(`${conflicts.length} owner(s) already have a different corner here; sort these out first: ${conflicts.join("; ")}`);
  if (cornerRows.length) await tx.insert(corners).values(cornerRows);
  // The official tick, logged like an admin's, as the system.
  const officials = cornerRows.filter((c) => c.official);
  if (officials.length) {
    const system = await systemActorId(tx);
    for (const c of officials) await recordAdminAction(tx, { adminUserId: system, action: "corner.official", targetType: "corner", targetId: c.id!, reason: OFFICIAL_REASON, before: { official: false }, after: { official: true } });
  }

  // Follows, into the kept corner; one per person per corner; never the owner's own.
  const followRows = new Map<string, typeof follows.$inferInsert>();
  for (const f of legacy.followRows) {
    const target = keptFor.get(f.corner_id);
    if (!target || !ownerHere.has(target.id)) continue; // its corner wasn't carried (owner missing)
    const follower = here.get(f.user_id);
    if (!follower) { skipped.followerMissing++; continue; }
    if (follower === ownerHere.get(target.id)) { skipped.ownFollow++; continue; }
    const k = `${follower}:${target.id}`;
    const prev = followRows.get(k);
    if (!prev || f.created_at < prev.createdAt!) followRows.set(k, { followerId: follower, cornerId: target.id, notify: !f.muted, createdAt: f.created_at });
  }
  const fr = [...followRows.values()];
  for (let i = 0; i < fr.length; i += 500) await tx.insert(follows).values(fr.slice(i, i + 500)).onConflictDoNothing();

  // The host's text posts.
  const postRows: (typeof cornerPosts.$inferInsert)[] = [];
  for (const p of legacy.postRows) {
    const target = keptFor.get(p.corner_id);
    if (!target || !ownerHere.has(target.id)) continue;
    const author = here.get(p.author_id);
    if (!author) { skipped.authorMissing++; continue; }
    if (p.author_id !== target.owner_id) { skipped.notByOwner++; continue; }
    const text = (p.body ?? "").trim();
    if (!text) { skipped.emptyPost++; continue; }
    if (text.length > POST_MAX) throw new Stop(`post ${p.id} is ${text.length} characters, over ${POST_MAX}`);
    postRows.push({ id: p.id, cornerId: target.id, authorUserId: author, text, createdAt: p.created_at, hiddenAt: p.hidden_at });
  }
  for (let i = 0; i < postRows.length; i += 500) await tx.insert(cornerPosts).values(postRows.slice(i, i + 500)).onConflictDoNothing();
  const carriedPosts = new Set(postRows.map((p) => p.id!));

  // Reactions on those posts: ours only, one per person per post (the latest).
  const allowed = new Set<string>(CORNER_REACTIONS);
  const reactionRows = new Map<string, typeof cornerPostReactions.$inferInsert>();
  for (const r of legacy.reactionRows) {
    if (!carriedPosts.has(r.post_id)) continue;
    const who = here.get(r.user_id);
    if (!who) { skipped.reactorMissing++; continue; }
    if (!allowed.has(r.emoji)) { skipped.otherEmoji++; continue; }
    const k = `${r.post_id}:${who}`;
    const prev = reactionRows.get(k);
    if (!prev || r.created_at > prev.createdAt!) reactionRows.set(k, { postId: r.post_id, userId: who, emoji: r.emoji, createdAt: r.created_at });
  }
  const rr = [...reactionRows.values()];
  for (let i = 0; i < rr.length; i += 500) await tx.insert(cornerPostReactions).values(rr.slice(i, i + 500)).onConflictDoNothing();

  // Check: everything planned is here.
  const keptIds = [...ownerHere.keys()];
  const count = async (q: Promise<{ n: number }[]>) => Number((await q)[0]?.n ?? 0);
  const haveCorners = keptIds.length ? await count(tx.select({ n: dsql<number>`count(*)::int` }).from(corners).where(and(inArray(corners.id, keptIds), eq(corners.status, "unlocked")))) : 0;
  if (haveCorners !== keptIds.length) throw new Stop(`expected ${keptIds.length} unlocked corners, found ${haveCorners}`);
  for (const f of fr) {
    // Cheap enough at this size (hundreds): every planned follow exists.
    const n = await count(tx.select({ n: dsql<number>`count(*)::int` }).from(follows).where(and(eq(follows.followerId, f.followerId), eq(follows.cornerId, f.cornerId))));
    if (n !== 1) throw new Stop(`follow ${f.followerId} → ${f.cornerId} missing after the write`);
  }
  const havePosts = postRows.length ? await count(tx.select({ n: dsql<number>`count(*)::int` }).from(cornerPosts).where(inArray(cornerPosts.id, [...carriedPosts]))) : 0;
  if (havePosts !== postRows.length) throw new Stop(`expected ${postRows.length} posts, found ${havePosts}`);

  return [
    `corners: ${cornerRows.length} carried (unlocked, granted; ${officials.length} official), ${alreadyHere} already here${skipped.ownerMissing.length ? `, ${skipped.ownerMissing.length} skipped (owner not imported: ${skipped.ownerMissing.join(", ")})` : ""}`,
    ...left.map((c) => `not carried: "${c.slug}" (${NOT_CARRIED.get(c.slug)}), with its ${legacyAll.followRows.filter((f) => f.corner_id === c.id).length} follows and ${legacyAll.postRows.filter((p) => p.corner_id === c.id).length} posts`),
    ...notes,
    `lanes: ${cornerRows.filter((c) => c.lane).length} matched one of ours; ${laneMisses.length} left empty for the owner to pick (${[...new Set(laneMisses)].map((l) => `"${l}"`).join(", ")})`,
    `follows: ${fr.length} (skipped: ${skipped.followerMissing} follower not imported, ${skipped.ownFollow} an owner following their own corner)`,
    `posts: ${postRows.length} text posts (skipped: ${skipped.authorMissing} author not imported, ${skipped.notByOwner} not by the owner, ${skipped.emptyPost} empty)`,
    `reactions: ${rr.length} (skipped: ${skipped.reactorMissing} person not imported, ${skipped.otherEmoji} an emoji this app doesn't have)`,
  ].join("\n");
}

// Run as a script; imported (the integration test), it only exports write().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then(() => process.exit(0))
    .catch((e) => {
      if (e instanceof Stop) console.error(`\nSTOPPED, nothing written: ${e.message}`);
      else console.error(e);
      process.exit(1);
    });
}
