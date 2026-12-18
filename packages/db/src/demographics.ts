/**
 * Demographics (ADR 0018 §9): a person's own gender, date of birth and state, the asks, the date-of-birth lock,
 * and the counts admins see. Private: nothing here is ever read into a public or player view.
 */
import { and, count, eq } from "drizzle-orm";
import {
  AGE_BANDS, DATE_OF_BIRTH_INVALID, DATE_OF_BIRTH_LOCKED, DEMOGRAPHICS_MAX_ASKS, GENDERS, ageBand, dateOfBirthProblem, demographicsAskNow,
  type DemographicsInsights, type DemographicsPatch, type MyDemographics,
} from "@contestly/shared/demographics";
import { db, type Tx } from "./client.js";
import { liveUser } from "./accounts.js";
import { recordAdminAction } from "./admin.js";
import { payHeldAwards } from "./climb.js";
import { getDemographicsConfig } from "./config.js";
import { canBePaidCash, cashAgeRefusal, userAgeStatus } from "./payable.js";
import { parties, partyPlayers, users, type User } from "./schema.js";

type Conn = Tx | typeof db;
const refused = (statusCode: number, message: string, details?: Record<string, unknown>) => Object.assign(new Error(message), { statusCode, details });

const answered = (u: Pick<User, "gender" | "dateOfBirth" | "birthYear" | "state">) => !!(u.gender || u.dateOfBirth || u.birthYear != null || u.state);

/** Parties they were seated in that finished: what the second ask waits for. */
async function finishedParties(conn: Conn, userId: string) {
  const [{ n }] = await conn.select({ n: count() }).from(partyPlayers).innerJoin(parties, eq(parties.id, partyPlayers.partyId))
    .where(and(eq(partyPlayers.userId, userId), eq(parties.status, "finished")));
  return Number(n);
}

/** The person's own view: their answers, their age status, the lock, and whether the app should ask now. */
export async function myDemographics(u: User, conn: Conn = db): Promise<MyDemographics> {
  const ask = answered(u) || u.demographicsAskedCount >= DEMOGRAPHICS_MAX_ASKS ? null
    : demographicsAskNow({ answered: false, askedCount: u.demographicsAskedCount, finishedParties: u.demographicsAskedCount ? await finishedParties(conn, u.id) : 0 }, await getDemographicsConfig(conn));
  return {
    gender: u.gender, dateOfBirth: u.dateOfBirth, birthYear: u.dateOfBirth ? null : u.birthYear, state: u.state,
    ageStatus: userAgeStatus(u), dateOfBirthLocked: !!u.dateOfBirthLockedAt, ask,
  };
}

function assertDateOfBirth(dateOfBirth: string | null | undefined) {
  if (!dateOfBirth) return;
  const problem = dateOfBirthProblem(dateOfBirth);
  if (problem) throw refused(422, DATE_OF_BIRTH_INVALID, { problem });
}

/**
 * The person saves their answers (any of them; null clears one). `ask` marks an ask answered or skipped, which counts
 * towards the two asks. A date of birth that has passed a cash check is theirs to change no more (409). Confirming
 * 18+ pays any Climb prize held for it, in the same transaction.
 */
export async function saveMyDemographics(userId: string, patch: DemographicsPatch, now = new Date()): Promise<MyDemographics> {
  assertDateOfBirth(patch.dateOfBirth);
  return db.transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(eq(users.id, userId)).for("no key update");
    if (patch.dateOfBirth !== undefined && patch.dateOfBirth !== u.dateOfBirth && u.dateOfBirthLockedAt) throw refused(409, DATE_OF_BIRTH_LOCKED);
    const { ask, ...fields } = patch;
    const counted = ask && u.demographicsAskedCount < DEMOGRAPHICS_MAX_ASKS ? { demographicsAskedCount: u.demographicsAskedCount + 1, demographicsAskedAt: now } : {};
    const [saved] = await tx.update(users).set({ ...fields, ...counted }).where(eq(users.id, userId)).returning();
    if (cashAgeRefusal(u) && !cashAgeRefusal(saved) && canBePaidCash(saved)) await payHeldAwards(tx, userId);
    return myDemographics(saved, tx);
  });
}

/** An admin's look at one person's demographics: logged, like any view of personal data. */
export async function adminViewDemographics(adminUserId: string, userId: string) {
  return db.transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(and(eq(users.id, userId), eq(users.isSystem, false)));
    if (!u) throw refused(404, "not_found");
    await recordAdminAction(tx, { adminUserId, action: "user.view_demographics", targetType: "user", targetId: userId, before: null, after: null });
    return adminDemographicsOf(u);
  });
}

const adminDemographicsOf = (u: User) => ({
  gender: u.gender, dateOfBirth: u.dateOfBirth, birthYear: u.birthYear, state: u.state, ageStatus: userAgeStatus(u),
  dateOfBirthLocked: !!u.dateOfBirthLockedAt, dateOfBirthLockedAt: u.dateOfBirthLockedAt?.toISOString() ?? null,
  askedCount: u.demographicsAskedCount, askedAt: u.demographicsAskedAt?.toISOString() ?? null,
});

/** An admin changes someone's answers, the date of birth too (locked or not), with a reason; logged before and after. */
export async function adminSetDemographics(adminUserId: string, userId: string, patch: Omit<DemographicsPatch, "ask">, reason: string) {
  assertDateOfBirth(patch.dateOfBirth);
  return db.transaction(async (tx) => {
    const [u] = await tx.select().from(users).where(and(eq(users.id, userId), eq(users.isSystem, false))).for("no key update");
    if (!u) throw refused(404, "not_found");
    // A new date of birth from an admin is unlocked again until it passes a cash check of its own.
    const unlock = patch.dateOfBirth !== undefined && patch.dateOfBirth !== u.dateOfBirth ? { dateOfBirthLockedAt: null } : {};
    const [saved] = await tx.update(users).set({ ...patch, ...unlock }).where(eq(users.id, userId)).returning();
    await recordAdminAction(tx, { adminUserId, action: "user.demographics_edit", targetType: "user", targetId: userId, reason, before: adminDemographicsOf(u), after: adminDemographicsOf(saved) });
    if (cashAgeRefusal(u) && !cashAgeRefusal(saved) && canBePaidCash(saved)) await payHeldAwards(tx, userId);
    return adminDemographicsOf(saved);
  });
}

/**
 * Counts by gender, age band and state for signed-up, live people (no brands, guests or system accounts).
 * Never rows. Age bands come from ageBand() in shared, over each distinct date of birth or birth year.
 */
export async function demographicsInsights(now = new Date()): Promise<DemographicsInsights> {
  const people = and(liveUser, eq(users.isGuest, false), eq(users.isBrand, false), eq(users.isSystem, false));
  const [byGender, byState, byAge, [{ total }]] = await Promise.all([
    db.select({ k: users.gender, n: count() }).from(users).where(people).groupBy(users.gender),
    db.select({ k: users.state, n: count() }).from(users).where(people).groupBy(users.state),
    db.select({ dateOfBirth: users.dateOfBirth, birthYear: users.birthYear, n: count() }).from(users).where(people).groupBy(users.dateOfBirth, users.birthYear),
    db.select({ total: count() }).from(users).where(people),
  ]);
  const genders = Object.fromEntries([...GENDERS, "unknown"].map((g) => [g, 0])) as DemographicsInsights["byGender"];
  for (const r of byGender) genders[r.k ?? "unknown"] = (genders[r.k ?? "unknown"] ?? 0) + Number(r.n);
  const bands = Object.fromEntries(AGE_BANDS.map((b) => [b, 0])) as DemographicsInsights["byAgeBand"];
  for (const r of byAge) { const b = ageBand(r, now); bands[b] = (bands[b] ?? 0) + Number(r.n); }
  const states: Record<string, number> = {};
  for (const r of byState) states[r.k ?? "unknown"] = (states[r.k ?? "unknown"] ?? 0) + Number(r.n);
  return { total: Number(total), byGender: genders, byAgeBand: bands, byState: states };
}
