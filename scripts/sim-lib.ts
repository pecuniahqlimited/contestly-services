/**
 * TEST-ONLY helpers shared by the sims: an API client with the dev identity header, an assertion tally, host-written
 * questions and party bodies, admin config changed and put back, and answer builders that read the server payload
 * straight from Postgres.
 * Nothing like this exists in the product.
 */
import { and, eq, sql } from "drizzle-orm";
import { climbRounds, contactMatches, db, ledgerAccounts, ledgerEntries, parties, users } from "@contestly/db";
import type { QuestionFormat } from "@contestly/game";
import { DEV_SIM_HEADER } from "@contestly/auth";
import { ACT_AS_HEADER, type ClimbGameType, type PartyLimits, type PartyQuestion } from "@contestly/shared";
import { partyQueue } from "@contestly/queue";

export const API = process.env.API_URL ?? `http://localhost:${process.env.API_PORT ?? 4000}`;
export const RT = process.env.RT_URL ?? `ws://localhost:${process.env.REALTIME_PORT ?? 4001}`;

let failures = 0;
export const ok = (cond: boolean, label: string) => {
  console.log(`${cond ? "✓" : "✗ FAIL"} ${label}`);
  if (!cond) failures++;
};
export const failureCount = () => failures;

/**
 * Admin config a sim changed, put back as it found it. Register each put-back right before the change; the
 * sim calls putBack() in a finally, so a failing sim restores too, and Ctrl-C or a kill runs them as well.
 * Each runs once, newest first; one that fails is logged and counts as a failure, and the rest still run.
 */
const putBacks: { what: string; run: () => Promise<unknown> }[] = [];
let exitHooked = false;
export function putBackLater(what: string, run: () => Promise<unknown>) {
  putBacks.push({ what, run });
  if (exitHooked) return;
  exitHooked = true;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      console.log(`\n(${signal}: putting the admin config back first)`);
      void putBack().finally(() => process.exit(130));
    });
  }
}
export async function putBack() {
  while (putBacks.length) {
    const { what, run } = putBacks.pop()!;
    try {
      await run();
      console.log(`(put back: ${what})`);
    } catch (e) {
      ok(false, `couldn't put back ${what}: ${(e as Error).message}`);
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A party's startsAt, this many minutes from now. */
export const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

// ---- host-written questions and parties (ADR 0020) ------------------------------------------

/** The lane the sims' parties take (POST /parties needs one, picked by hand). */
export const SIM_CATEGORY = "General knowledge";
const SIM_FACTS: [string, string[], number][] = [
  ["Which city is Nigeria's capital?", ["Lagos", "Abuja", "Kano", "Ibadan"], 1],
  ["Which river joins the Niger at Lokoja?", ["Benue", "Ogun", "Cross", "Kaduna"], 0],
  ["Jollof rice is mostly cooked with which grain?", ["Millet", "Maize", "Rice", "Sorghum"], 2],
  ["Which colour is NOT on Nigeria's flag?", ["Green", "White", "Red", "None of these"], 2],
  ["Which year did Nigeria become independent?", ["1957", "1963", "1966", "1960"], 3],
  ["Which state is Lagos Island in?", ["Lagos", "Ogun", "Oyo", "Edo"], 0],
  ["Which of these is a Nigerian currency unit?", ["Cedi", "Naira", "Rand", "Shilling"], 1],
  ["The Super Eagles play which sport?", ["Basketball", "Cricket", "Football", "Rugby"], 2],
  ["Which city is known as the Centre of Excellence?", ["Kano", "Enugu", "Jos", "Lagos"], 3],
  ["Which ocean is off Nigeria's coast?", ["Atlantic", "Indian", "Pacific", "Arctic"], 0],
];
/**
 * `n` valid host-written questions (four distinct options, one marked right), in a known order, the right option moving
 * about so a wrong pick and a right one differ. `topic` makes the wording the run's own; past the ten built in, numbered ones.
 */
export function simQuestions(n = 3, topic?: string): PartyQuestion[] {
  return Array.from({ length: n }, (_, i) => {
    const [question, options, correctIndex] = SIM_FACTS[i % SIM_FACTS.length];
    const round = Math.floor(i / SIM_FACTS.length);
    const text = `${topic ? `${topic}: ` : ""}${question}${round ? ` (round ${round + 1})` : ""}`;
    return { question: text.slice(0, 200), options: [...options], correctIndex };
  });
}

/**
 * A POST /parties body: a free, private party of three host-written questions at 5 s each, starting in 30 minutes. `over`
 * replaces any field (the stakes, the seats, the questions…).
 */
export const partyBody = <T extends Record<string, unknown>>(title: string, over: T = {} as T) => ({
  title, category: SIM_CATEGORY, questions: simQuestions(3), secondsPerQuestion: 5, maxPlayers: 6,
  funding: "pooled", entryKobo: 0, split: "winner", visibility: "private", startsAt: inMinutes(30), ...over,
});
/** The stakes of a host-funded cash prize (ADR 0020): free to enter, the host's prize (plus the fee) held at creation. */
export const hostCashPrize = (hostPoolKobo: number) => ({ funding: "host", prizeKind: "cash", entryKobo: 0, hostPoolKobo });

/** The first dev admin (DEV_ADMIN_HANDLES), who changes and puts back admin config for the sims. */
export const SIM_ADMIN = (process.env.DEV_ADMIN_HANDLES ?? "tunde").split(",")[0].trim();

/**
 * Change the party limits for this run (GET/PUT /admin/party-limits), put back as found when the sim ends: entries
 * on (`{ entriesEnabled: true }`, ADR 0020 keeps them off), or a platform fee (`{ feeBps, feeMinKobo, feeMaxKobo }`).
 */
export async function setPartyLimits(change: Partial<PartyLimits>, what: string): Promise<PartyLimits> {
  const { limits: found } = await api<{ limits: PartyLimits }>(SIM_ADMIN, "GET", "/admin/party-limits");
  putBackLater(`the party limits (${what})`, async () => {
    const { limits: now } = await api<{ limits: PartyLimits }>(SIM_ADMIN, "GET", "/admin/party-limits");
    const back = Object.fromEntries(Object.keys(change).map((k) => [k, found[k as keyof PartyLimits]]));
    await api(SIM_ADMIN, "PUT", "/admin/party-limits", { limits: { ...now, ...back } });
  });
  return (await api<{ limits: PartyLimits }>(SIM_ADMIN, "PUT", "/admin/party-limits", { limits: { ...found, ...change } })).limits;
}

/**
 * Start a party now instead of at its time: make it due, then promote the worker's delayed start job (the code path
 * it runs anyway). Due first, because a start job that fires well before startsAt is taken for one whose start has
 * moved and skipped (EARLY_JOB_SLACK_MS in the worker). Sims only; the product's way is POST /parties/:id/start-now.
 */
export async function promoteStart(partyId: string) {
  const job = await partyQueue().getJob(`start-${partyId}`);
  if (!job) throw new Error(`start job for ${partyId} not found — is the API running?`);
  await db.update(parties).set({ startsAt: new Date() }).where(eq(parties.id, partyId));
  await job.promote();
}

/** Poll until `probe` returns a truthy value, or give up and return null. */
export async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, { tries = 60, everyMs = 500 } = {}): Promise<T | null> {
  for (let i = 0; i < tries; i++) {
    const v = await probe();
    if (v) return v;
    await sleep(everyMs);
  }
  return null;
}

/**
 * A party settled and the worker's record_progress job after it has run (who played whom, corner progress):
 * what anything reading "your people" or a host's progress right after a party needs to wait for.
 */
export function waitForProgress(partyId: string) {
  return waitFor(async () => {
    const [p] = await db.select({ status: parties.status, at: parties.progressRecordedAt }).from(parties).where(eq(parties.id, partyId));
    return p?.status === "finished" && !!p.at;
  }, { tries: 60, everyMs: 500 });
}

/**
 * Every request a sim sends marks its account as sim data (DEV_SIM_HEADER), so the parties and corners it makes
 * stay out of real people's suggestions. dev:bots calls leaveUnmarked(): its bots play with real dev accounts.
 */
let marksSim = true;
export const leaveUnmarked = () => void (marksSim = false);
export const simHeaders = (): Record<string, string> => (marksSim ? { [DEV_SIM_HEADER]: "1" } : {});

/** A person acting as a brand (ADR 0017): nobody signs in as a brand, so `person` sends the x-act-as header for it. */
export type ActingAs = { person: string; brand: string };
/** Who a call is from: a dev user's handle, or a person acting as a brand (by the brand's handle). */
export type Caller = string | ActingAs;
const brandIds = new Map<string, string>();
async function brandIdOf(handle: string): Promise<string> {
  if (!brandIds.has(handle)) {
    const [u] = await db.select({ id: users.id }).from(users).where(and(eq(users.handle, handle), eq(users.isBrand, true)));
    if (!u) throw new Error(`no brand with handle ${handle}`);
    brandIds.set(handle, u.id);
  }
  return brandIds.get(handle)!;
}
async function callerHeaders(who: Caller): Promise<Record<string, string>> {
  if (typeof who === "string") return { "x-dev-user": who };
  return { "x-dev-user": who.person, [ACT_AS_HEADER]: await brandIdOf(who.brand) };
}

/** Calls the API as a dev user (or a person acting as a brand). Returns { status, body } so callers can assert on refusals too. */
export async function call<T = any>(handle: Caller, method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(await callerHeaders(handle)), ...simHeaders(), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = res.status === 204 ? ({} as T) : ((await res.json().catch(() => ({}))) as T);
  return { status: res.status, body: json };
}

/** Like call(), but throws on any non-2xx (except 402, which the sims assert on). */
export async function api<T = any>(handle: Caller, method: string, path: string, body?: unknown): Promise<T> {
  const { status, body: json } = await call<T>(handle, method, path, body);
  if (status >= 300 && status !== 402) throw new Error(`${method} ${path} → ${status}: ${JSON.stringify(json)}`);
  return json;
}

/** The date of birth sims give their players: cash (prize parties, hosting one, Climb prizes, withdrawals) is 18+ (ADR 0018 §9). */
export const SIM_ADULT_DOB = "1990-06-15";

/** Each handle confirmed 18+ through PATCH /me/demographics, unless it already is (a locked date of birth stays as it is). */
export async function confirmAdults(...handles: string[]) {
  for (const h of handles) {
    if ((await api<{ ageStatus: string }>(h, "GET", "/me/demographics")).ageStatus === "adult") continue;
    await api(h, "PATCH", "/me/demographics", { dateOfBirth: SIM_ADULT_DOB });
  }
}

export const walletTotal = async (handle: string) => {
  const w = (await api(handle, "GET", "/me")).wallet as { cashKobo: number; bonusKobo: number };
  return w.cashKobo + w.bonusKobo;
};

/**
 * Net money a party moved for one user (entries, refunds, prizes; cash and bonus together), read
 * from the ledger by reference. Unlike a wallet before/after, it can't be thrown off by some other
 * party settling or refunding at the same moment.
 */
export async function partyNetKobo(userId: string, partyId: string): Promise<number> {
  const [row] = await db
    .select({ net: sql<number>`coalesce(sum(${ledgerEntries.amountKobo}), 0)` })
    .from(ledgerEntries)
    .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerEntries.accountId))
    .where(and(eq(ledgerAccounts.userId, userId), eq(ledgerEntries.refType, "party"), eq(ledgerEntries.refId, partyId)));
  return Number(row?.net ?? 0);
}

/** The right answer for each format, straight from the server payload (test-only). */
export function correctAnswer(format: QuestionFormat, payload: any): unknown {
  switch (format) {
    case "pick_one":
    case "picture": return { index: payload.correctIndex };
    case "pick_all": return { indexes: payload.correctIndexes };
    case "order": return { order: payload.correctOrder };
    case "match": return { pairs: payload.pairs };
  }
}

/** A deliberately wrong answer. */
export function wrongAnswer(format: QuestionFormat, payload: any): unknown {
  switch (format) {
    case "pick_one":
    case "picture": return { index: (payload.correctIndex + 1) % payload.options.length };
    case "pick_all": return { indexes: [payload.correctIndexes[0] === 0 ? 1 : 0].filter((i) => !payload.correctIndexes.includes(i)) };
    case "order": return { order: [...payload.correctOrder].reverse() };
    case "match": return { pairs: payload.pairs.map((p: number) => (p + 1) % payload.right.length) };
  }
}

/** Deep-scan a payload for anything that looks like a leaked correct answer. */
export function leaks(view: unknown): string[] {
  const banned = ["correctIndex", "correctIndexes", "correctOrder", "pairs"];
  const found: string[] = [];
  const walk = (o: unknown) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (banned.includes(k)) found.push(k);
      walk(v);
    }
  };
  walk(view);
  return found;
}

// ---- The Climb (test-only: the "perfect player" reads round answers from Postgres) ----

/** Wait until the server opens the next round, then fetch it. */
export async function nextClimbRound(handle: string, state: any) {
  while (!state.round && state.run.status === "active") {
    await sleep(Math.max(0, Date.parse(state.nextOpensAt) - Date.now()) + 50);
    state = await api(handle, "GET", `/climb/runs/${state.run.id}`);
  }
  return state;
}

/** The answer a perfect player gives, from the stored round (test-only). */
export async function rightClimbAnswer(roundId: string) {
  const [r] = await db.select().from(climbRounds).where(eq(climbRounds.id, roundId));
  const p = r.payload as any;
  const byType: Record<ClimbGameType, () => unknown> = {
    pattern: () => ({ index: p.correctIndex }),
    scramble: () => ({ word: p.word }),
    word_hunt: () => ({ words: p.placed }),
    quick_maths: () => ({ value: p.value }),
    memory: () => ({ sequence: p.sequence }),
    pattern_recall: () => ({ sequence: p.sequence }),
    word_search: () => ({ found: p.placements }),
  };
  return byType[r.gameType as ClimbGameType]();
}
export const wrongClimbAnswer = { index: -1, word: "zzzz", words: [], value: -999999, sequence: [], found: [] };


/**
 * TEST-ONLY: `a` has `b`'s number in their contacts, as POST /me/contacts/match would record after both added a
 * phone (which needs a real SMS). Contacts are your people and can message each other directly (ADR 0012).
 */
export async function makeContacts(aHandle: string, bHandle: string) {
  const id = async (h: string) => (await db.select({ id: users.id }).from(users).where(eq(users.handle, h)))[0].id;
  await db.insert(contactMatches).values({ userId: await id(aHandle), contactUserId: await id(bHandle) }).onConflictDoNothing();
}

// ---- mail and brands (Mailpit; ADR 0017) ------------------------------------------------

export const MAILPIT = process.env.MAILPIT_URL ?? "http://localhost:8025";
/** The newest mail to `to` in Mailpit: its text, or null. */
export async function latestMail(to: string): Promise<{ id: string; text: string; subject: string } | null> {
  const search = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}&limit=1`)).json() as { messages?: { ID: string; Subject: string }[] };
  const m = search.messages?.[0];
  if (!m) return null;
  const msg = await (await fetch(`${MAILPIT}/api/v1/message/${m.ID}`)).json() as { Text: string };
  return { id: m.ID, text: msg.Text, subject: m.Subject };
}
/** The 6-digit code in the newest mail to `to` (waiting for it to land). */
export async function mailedCode(to: string): Promise<string> {
  const mail = await waitFor(async () => latestMail(to), { tries: 40, everyMs: 250 });
  const code = mail?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`no code mailed to ${to}`);
  return code;
}

/**
 * Play a Climb run through the API to its end: the first `right` rounds answered right (TEST-ONLY: the answers are read
 * from Postgres), every round after wrong. `state` is a run's state as POST /climb/runs or /challenges/:id/play gives it.
 * The run as it ended.
 */
export async function playClimbRun(handle: string, state: any, right = 0) {
  let answered = 0;
  while (state.run.status === "active") {
    state = await nextClimbRound(handle, state);
    if (!state.round) break;
    const answer = answered++ < right ? await rightClimbAnswer(state.round.id) : wrongClimbAnswer;
    const out = await api(handle, "POST", `/climb/runs/${state.run.id}/answer`, { roundId: state.round.id, answer });
    state = out.run.status === "active" ? await api(handle, "GET", `/climb/runs/${state.run.id}`) : { run: out.run };
  }
  return state.run;
}

/**
 * Send a Climb challenge (ADR 0020 decision 13) the way the app does: play a run (stage 1 cleared when `clearFirst`),
 * then POST /challenges from it. `extra` adds the expiry or message. The raw response.
 */
export async function sendChallenge(from: string, inviteeIds: string[], opts: { clearFirst?: boolean; extra?: Record<string, unknown> } = {}) {
  const run = await playClimbRun(from, await api(from, "POST", "/climb/runs"), opts.clearFirst ? 2 : 0);
  return call(from, "POST", "/challenges", { runId: run.id, invitees: inviteeIds, ...opts.extra });
}

/** The PNG signature and a few bytes: what a logo upload's attach check reads. */
export const SIM_PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Array(56).fill(7)]);

/** A logo uploaded as the app does it: an upload URL acting as the brand, the bytes PUT straight to storage. Returns the key. */
export async function uploadLogo(as: ActingAs, bytes: Uint8Array = SIM_PNG): Promise<string> {
  const { key, upload } = await api<{ key: string; upload: { url: string; headers: Record<string, string> } }>(as, "POST", "/images/uploads", { purpose: "brand_logo", contentType: "image/png", bytes: bytes.length });
  const put = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: bytes as Uint8Array<ArrayBuffer> });
  if (!put.ok) throw new Error(`logo upload → ${put.status}`);
  return key;
}

/**
 * A verified brand `owner` owns, through the real API (ADR 0017): made if missing, its checklist filled in, the
 * business email confirmed by the code from Mailpit, sent for review and approved by `approver` (any dev header
 * passes requireAdmin; never someone on its team). Reused as it is when it's already verified. Returns its id.
 */
export async function verifiedBrand(owner: string, handle: string, name: string, approver: string): Promise<string> {
  const mine = await api<{ brands: { id: string; handle: string; verificationStatus: string }[] }>(owner, "GET", "/me/brands");
  let id = mine.brands.find((b) => b.handle === handle)?.id;
  if (id && mine.brands.find((b) => b.id === id)!.verificationStatus === "verified") return id;
  if (!id) id = (await api(owner, "POST", "/brands", { name, handle, logoEmoji: "🏷️", lane: "General knowledge" })).id as string;
  const domain = `${handle.replace(/[^a-z0-9]/g, "")}.example`;
  await api(owner, "PATCH", `/brands/${id}`, { registrationNumber: "RC1234567", logoKey: await uploadLogo({ person: owner, brand: handle }), siteUrl: `https://${domain}`, cashPrizes: false });
  const settings = await api(owner, "GET", `/brands/${id}/settings`);
  if (!settings.checklist.businessEmail) {
    const email = `team+${Date.now()}@${domain}`;
    await api(owner, "POST", `/brands/${id}/business-email/start`, { email });
    await api(owner, "POST", `/brands/${id}/business-email/verify`, { email, code: await mailedCode(email) });
  }
  if (settings.verification.status !== "in_review") await api(owner, "POST", `/brands/${id}/verification/submit`);
  await api(approver, "POST", `/admin/brands/${id}/approve`, { reason: "Sim: checklist complete" });
  return id;
}

/** Put `member` on the brand's team with `role` through invites (idempotent: already on it, nothing changes). */
export async function onTeam(owner: string, brandId: string, member: string, role: "admin" | "host" | "viewer") {
  const team = await api<{ members: { handle: string; role: string }[] }>(owner, "GET", `/brands/${brandId}/team`);
  const there = team.members.find((m) => m.handle === member);
  if (there) {
    if (there.role !== role && there.role !== "owner") await api(owner, "PATCH", `/brands/${brandId}/members/${(await db.select({ id: users.id }).from(users).where(eq(users.handle, member)))[0].id}`, { role });
    return;
  }
  const { inviteId } = await api(owner, "POST", `/brands/${brandId}/invites`, { handle: member, role });
  await api(member, "POST", `/brand-invites/${inviteId}/accept`);
}
