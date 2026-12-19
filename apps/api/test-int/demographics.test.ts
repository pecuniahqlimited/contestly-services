/**
 * Demographics and 18+ for cash (ADR 0018 §9) against the real database: GET/PATCH /me/demographics (validation, the
 * two asks, the second after a finished party, never a third); the age gate on joining a prize party (cash and goods)
 * and creating one (as a person and as a brand), free parties open to everyone; Climb prizes held until 18+ is
 * confirmed, then paid; the date-of-birth lock and an admin's change with a reason; the admin's logged view, the
 * counts and the config; and privacy: no demographics in any non-admin response or code path. Withdrawals are in
 * payments.test.ts (their setup lives there).
 */
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { adminActions, approveAward, climbAwards, db, getDemographicsConfig, ledger, parties, partyPlayers, setDemographicsConfig, sql, takeSeat, users, type Party, type User } from "@contestly/db";
import { kobo } from "@contestly/shared";
import type { DemographicsConfig } from "@contestly/shared/demographics";
import { as, asBrand, giveSet, hostQuestions, makeBrand, makeUser, tag, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let admin: User;
let host: User;
let configWas: DemographicsConfig;
let n = 0;
const person = (extra: Parameters<typeof makeUser>[1] = {}) => makeUser(`dg${++n}`, extra);
const thisYear = new Date().getUTCFullYear();
const minorDob = `${thisYear - 15}-03-01`;

const getMine = (u: User) => app.inject({ url: "/me/demographics", headers: as(u) });
const patchMine = (u: User, payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: "/me/demographics", headers: as(u), payload });
const reload = async (u: User) => (await db.select().from(users).where(eq(users.id, u.id)))[0];
const fund = (u: { id: string }, amountKobo: number) => db.transaction((tx) => ledger.post(tx, { userId: u.id, kind: "cash", amountKobo, type: "topup", idempotencyKey: `t:dg:${tag}:${randomUUID()}` }));

async function openParty(over: Partial<typeof parties.$inferInsert> = {}): Promise<Party> {
  const [p] = await db.insert(parties).values({
    createdByUserId: host.id, title: `Demo ${++n}`, lanes: ["General knowledge"], entryKobo: 0, maxPlayers: 10,
    funding: "host", hostPoolKobo: 0, prizeKind: "cash", split: [100], startsAt: new Date(Date.now() + 3_600_000), ...over,
  }).returning();
  return giveSet(p);
}
const join_ = (u: User, p: Party) => app.inject({ method: "POST", url: `/parties/${p.id}/join`, headers: as(u) });
const freeBody = (over: Record<string, unknown> = {}) => ({ title: `Night ${tag}`, lanes: ["General knowledge"], questions: hostQuestions(), funding: "pooled", entryKobo: 0, maxPlayers: 6, split: "winner", ...over });

beforeAll(async () => {
  ({ app } = await testApp());
  admin = await makeUser(`dgadmin`, { adminRole: "admin" });
  host = await person();
  configWas = await getDemographicsConfig();
  await setDemographicsConfig({ onboardingStep: true, secondAskAfterFinishedParties: 1 });
});
afterAll(async () => {
  await setDemographicsConfig(configWas);
  await app.close();
  await sql.end();
});

describe("GET/PATCH /me/demographics", () => {
  it("a new person is asked in onboarding; saving answers stops the asks", async () => {
    const u = await person({ dateOfBirth: null });
    const first = (await getMine(u)).json();
    expect(first).toMatchObject({ gender: null, dateOfBirth: null, birthYear: null, state: null, ageStatus: "unknown", dateOfBirthLocked: false, ask: "onboarding" });
    const saved = await patchMine(u, { gender: "female", dateOfBirth: "1999-04-02", state: "lagos", ask: "onboarding" });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ gender: "female", dateOfBirth: "1999-04-02", state: "lagos", ageStatus: "adult", ask: null });
    expect((await reload(u)).demographicsAskedCount).toBe(1);
  });

  it("every field is optional and null clears one; an edit from Me doesn't count as an ask", async () => {
    const u = await person({ dateOfBirth: null });
    expect((await patchMine(u, { state: "outside_nigeria" })).json().state).toBe("outside_nigeria");
    expect((await patchMine(u, { state: null, gender: "prefer_not_to_say" })).json()).toMatchObject({ state: null, gender: "prefer_not_to_say" });
    expect((await reload(u)).demographicsAskedCount).toBe(0);
  });

  it("a date of birth in the future, more than 100 years ago or not a date is refused; an unknown state or field too", async () => {
    const u = await person({ dateOfBirth: null });
    const future = await patchMine(u, { dateOfBirth: `${thisYear + 1}-01-01` });
    expect(future.statusCode).toBe(422);
    expect(future.json()).toMatchObject({ error: "date_of_birth_invalid", details: { problem: "future" } });
    expect((await patchMine(u, { dateOfBirth: `${thisYear - 101}-01-01` })).json().details.problem).toBe("too_old");
    expect((await patchMine(u, { dateOfBirth: "2001-02-30" })).statusCode).toBe(400);
    expect((await patchMine(u, { state: "atlantis" })).statusCode).toBe(400);
    expect((await patchMine(u, { phone: "+2348000000000" })).statusCode).toBe(400);
    expect((await reload(u)).dateOfBirth).toBeNull();
  });

  it("skipped in onboarding: asked once more after their first finished party, then never again", async () => {
    const u = await person({ dateOfBirth: null });
    expect((await patchMine(u, { ask: "onboarding" })).json().ask).toBeNull(); // skipped: no party finished yet
    const [p] = await db.insert(parties).values({ createdByUserId: host.id, title: `Done ${++n}`, lanes: ["General knowledge"], entryKobo: 0, maxPlayers: 5, funding: "pooled", split: [100], status: "finished", startsAt: new Date() }).returning();
    await db.insert(partyPlayers).values({ partyId: p.id, userId: u.id });
    expect((await getMine(u)).json().ask).toBe("second");
    expect((await patchMine(u, { ask: "second" })).json().ask).toBeNull();
    const after = await reload(u);
    expect(after.demographicsAskedCount).toBe(2);
    expect(after.demographicsAskedAt).not.toBeNull();
    // A third "ask" isn't counted and nothing asks again.
    await patchMine(u, { ask: "second" });
    expect((await reload(u)).demographicsAskedCount).toBe(2);
    expect((await getMine(u)).json().ask).toBeNull();
  });

  it("the config turns the onboarding step and the second ask off", async () => {
    const u = await person({ dateOfBirth: null });
    await setDemographicsConfig({ onboardingStep: false, secondAskAfterFinishedParties: 0 });
    try {
      expect((await getMine(u)).json().ask).toBeNull();
    } finally {
      await setDemographicsConfig({ onboardingStep: true, secondAskAfterFinishedParties: 1 });
    }
  });

  it("a guest answers in onboarding (before saving a profile) and keeps it; a brand has none", async () => {
    const guest = await person({ isGuest: true, email: null, emailVerifiedAt: null, dateOfBirth: null });
    expect((await getMine(guest)).json().ask).toBe("onboarding");
    expect((await patchMine(guest, { gender: "male", ask: "onboarding" })).json()).toMatchObject({ gender: "male", ask: null });
    const owner = await person();
    const brand = await makeBrand(owner);
    expect((await app.inject({ url: "/me/demographics", headers: asBrand(owner, brand) })).json().error).toBe("not_available_as_brand");
  });
});

describe("the age gate on prize parties", () => {
  it("joining a cash prize party: unknown → age_confirmation_required, a minor → age_restricted, an adult joins", async () => {
    const p = await openParty({ hostPoolKobo: kobo(1_000) });
    const unknown = await person({ dateOfBirth: null });
    const res = await join_(unknown, p);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe("age_confirmation_required");
    expect((await join_(await person({ dateOfBirth: minorDob }), p)).json().error).toBe("age_restricted");
    expect((await join_(await person({ dateOfBirth: null, birthYear: thisYear - 18 }), p)).json().error).toBe("age_confirmation_required");
    expect((await join_(await person({ dateOfBirth: null, birthYear: thisYear - 30 }), p)).statusCode).toBe(201);
    // Confirming a date of birth and trying again works, and locks it.
    expect((await patchMine(unknown, { dateOfBirth: "2000-01-01" })).statusCode).toBe(200);
    expect((await join_(unknown, p)).statusCode).toBe(201);
    expect((await reload(unknown)).dateOfBirthLockedAt).not.toBeNull();
    expect((await patchMine(unknown, { dateOfBirth: "2000-01-02" })).json().error).toBe("date_of_birth_locked");
    expect((await patchMine(unknown, { dateOfBirth: "2000-01-01", state: "oyo" })).statusCode).toBe(200); // the same date isn't a change
  });

  it("a goods prize party is a prize party too; guests are asked to sign up for it", async () => {
    const p = await openParty({ prizeKind: "product" });
    expect((await join_(await person({ dateOfBirth: minorDob }), p)).json().error).toBe("age_restricted");
    expect((await join_(await person({ isGuest: true, email: null, emailVerifiedAt: null, dateOfBirth: null }), p)).json().error).toBe("sign_up_required");
  });

  it("free parties are open to under-18s and to people who haven't said", async () => {
    const p = await openParty();
    expect((await join_(await person({ dateOfBirth: minorDob }), p)).statusCode).toBe(201);
    expect((await join_(await person({ dateOfBirth: null }), p)).statusCode).toBe(201);
  });

  it("creating a cash prize party: refused for a minor or unknown before anything is held; an adult hosts it", async () => {
    const body = freeBody({ funding: "host", hostPoolKobo: kobo(500), maxPlayers: 4 });
    for (const [dob, code] of [[minorDob, "age_restricted"], [null, "age_confirmation_required"]] as const) {
      const u = await person({ dateOfBirth: dob });
      await fund(u, kobo(5_000));
      const res = await app.inject({ method: "POST", url: "/parties", headers: as(u), payload: body });
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json().error).toBe(code);
      expect((await ledger.balances(u.id)).cashKobo).toBe(kobo(5_000));
    }
    const adult = await person();
    await fund(adult, kobo(5_000));
    expect((await app.inject({ method: "POST", url: "/parties", headers: as(adult), payload: body })).statusCode).toBe(201);
    // A free party needs no age.
    expect((await app.inject({ method: "POST", url: "/parties", headers: as(await person({ dateOfBirth: minorDob })), payload: freeBody() })).statusCode).toBe(201);
  });

  it("a brand's goods party: the acting person's age counts", async () => {
    const owner = await person({ dateOfBirth: minorDob });
    const brand = await makeBrand(owner, { verified: true });
    const goods = freeBody({ funding: "host", hostPoolKobo: 0, prizeKind: "product", places: [{ text: "A hoodie" }], maxPlayers: 4 });
    expect((await app.inject({ method: "POST", url: "/parties", headers: asBrand(owner, brand), payload: goods })).json().error).toBe("age_restricted");
    await db.update(users).set({ dateOfBirth: "1985-05-05" }).where(eq(users.id, owner.id));
    expect((await app.inject({ method: "POST", url: "/parties", headers: asBrand(owner, brand), payload: goods })).statusCode).toBe(201);
  });
});

describe("Climb cash prizes", () => {
  const award = async (u: User) => (await db.insert(climbAwards).values({ week: `1999-01-${String(++n % 28 + 1).padStart(2, "0")}`, scope: `dg${tag}${n}`, place: 1, userId: u.id, points: 50, amountKobo: kobo(700) }).returning())[0];

  it("approved for someone not confirmed 18+: held, then paid the moment they confirm, their date of birth locked", async () => {
    const u = await person({ dateOfBirth: null });
    const a = await award(u);
    const held = await db.transaction((tx) => approveAward(tx, a.id, admin.id));
    expect(held.status).toBe("approved");
    expect((await ledger.balances(u.id)).cashKobo).toBe(0);
    await patchMine(u, { dateOfBirth: "1995-07-07" });
    const [paid] = await db.select().from(climbAwards).where(eq(climbAwards.id, a.id));
    expect(paid.status).toBe("paid");
    expect((await ledger.balances(u.id)).cashKobo).toBe(kobo(700));
    expect((await reload(u)).dateOfBirthLockedAt).not.toBeNull();
  });

  it("an adult's prize is paid on approval; a minor's stays held", async () => {
    const adult = await person();
    const a = await award(adult);
    expect((await db.transaction((tx) => approveAward(tx, a.id, admin.id))).status).toBe("paid");
    const minor = await person({ dateOfBirth: minorDob });
    const m = await award(minor);
    expect((await db.transaction((tx) => approveAward(tx, m.id, admin.id))).status).toBe("approved");
    const view = (await app.inject({ url: `/admin/climb/awards?week=${m.week}`, headers: as(admin) })).json();
    expect(view.find((x: { id: string }) => x.id === m.id)?.canBePaid).toBe(false);
  });
});

describe("admin", () => {
  it("the user detail carries the age status; the answers are a separate view, logged", async () => {
    const u = await person({ gender: "male", state: "kano" });
    const detail = (await app.inject({ url: `/admin/users/${u.id}`, headers: as(admin) })).json();
    expect(detail.user).toMatchObject({ ageStatus: "adult", demographicsGiven: true });
    expect(JSON.stringify(detail)).not.toContain("kano");
    const view = await app.inject({ url: `/admin/users/${u.id}/demographics`, headers: as(admin) });
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json()).toMatchObject({ gender: "male", state: "kano", dateOfBirth: "1990-06-15", ageStatus: "adult", askedCount: 0 });
    const logged = await db.select().from(adminActions).where(and(eq(adminActions.targetId, u.id), eq(adminActions.action, "user.view_demographics")));
    expect(logged).toHaveLength(1);
    expect((await app.inject({ url: `/admin/users/${u.id}/demographics`, headers: as(u) })).statusCode).toBe(403);
  });

  it("an admin changes a locked date of birth with a reason, logged before and after; it's unlocked until it passes again", async () => {
    const u = await person({ dateOfBirthLockedAt: new Date() });
    const url = `/admin/users/${u.id}/demographics`;
    expect((await app.inject({ method: "PATCH", url, headers: as(admin), payload: { dateOfBirth: "1990-06-16" } })).statusCode).toBe(400);
    const res = await app.inject({ method: "PATCH", url, headers: as(admin), payload: { dateOfBirth: "1990-06-16", reason: "Typo, checked their ID" } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ dateOfBirth: "1990-06-16", dateOfBirthLocked: false });
    const [log] = await db.select().from(adminActions).where(and(eq(adminActions.targetId, u.id), eq(adminActions.action, "user.demographics_edit")));
    expect(log.reason).toBe("Typo, checked their ID");
    expect(log.before).toMatchObject({ dateOfBirth: "1990-06-15", dateOfBirthLocked: true });
    expect(log.after).toMatchObject({ dateOfBirth: "1990-06-16" });
  });

  it("insights are counts only, never rows", async () => {
    await person({ gender: "female", state: "enugu", dateOfBirth: "2003-01-01" });
    const res = await app.inject({ url: "/admin/insights/demographics", headers: as(admin) });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(["byAgeBand", "byGender", "byState", "total"]);
    expect(body.byGender.female).toBeGreaterThan(0);
    expect(body.byState.enugu).toBeGreaterThan(0);
    expect(Object.keys(body.byAgeBand).sort()).toEqual(["18_24", "25_34", "35_44", "45_plus", "under_18", "unknown"]);
    expect(JSON.stringify(body)).not.toMatch(/"id"|handle|dateOfBirth/);
    expect((await app.inject({ url: "/admin/insights/demographics", headers: as(host) })).statusCode).toBe(403);
  });

  it("the config: read, and saved with a reason, logged", async () => {
    expect((await app.inject({ url: "/admin/demographics-config", headers: as(admin) })).json().config).toEqual({ onboardingStep: true, secondAskAfterFinishedParties: 1 });
    const config = { onboardingStep: true, secondAskAfterFinishedParties: 2 };
    expect((await app.inject({ method: "PUT", url: "/admin/demographics-config", headers: as(admin), payload: { config } })).statusCode).toBe(400);
    const saved = await app.inject({ method: "PUT", url: "/admin/demographics-config", headers: as(admin), payload: { config, reason: "Ask after two parties" } });
    expect(saved.json().config).toEqual(config);
    await setDemographicsConfig({ onboardingStep: true, secondAskAfterFinishedParties: 1 });
  });
});

describe("privacy: demographics never leave in a non-admin response", () => {
  const SECRET_STATE = "zamfara";
  const SECRET_DOB = "1977-11-23";
  it("not in /me, profiles, people search, the feed or a party's players", async () => {
    const u = await person({ gender: "female", state: SECRET_STATE, dateOfBirth: SECRET_DOB, displayName: `Private ${tag}` });
    const viewer = await person();
    const p = await openParty();
    await db.transaction((tx) => takeSeat(tx, p, u.id, 0));
    const responses = await Promise.all([
      app.inject({ url: "/me", headers: as(u) }),
      app.inject({ url: `/users/${u.handle}`, headers: as(viewer) }),
      app.inject({ url: `/users/${u.handle}/activity`, headers: as(viewer) }),
      app.inject({ url: `/users/search?q=${encodeURIComponent(u.handle)}`, headers: as(viewer) }),
      app.inject({ url: "/feed", headers: as(viewer) }),
      app.inject({ url: `/parties/${p.id}`, headers: as(viewer) }),
    ]);
    for (const r of responses) {
      expect(r.statusCode, r.body).toBeLessThan(400);
      expect(r.body).not.toContain(SECRET_STATE);
      expect(r.body).not.toContain(SECRET_DOB);
      expect(r.body).not.toMatch(/"gender"|"dateOfBirth"|"birthYear"|"state":"/);
    }
  });

  it("in the API's code, only the demographics routes and the admin user detail read the answers", () => {
    const src = join(import.meta.dirname, "../src");
    const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });
    const readers = files(src).filter((f) => /users\.(gender|dateOfBirth|birthYear|state)\b|\bu\.(gender|dateOfBirth|birthYear|state)\b/.test(readFileSync(f, "utf8")));
    expect(readers.map((f) => f.slice(src.length + 1)).sort()).toEqual(["routes/adminClimb.ts", "routes/adminUsers.ts"]);
  });
});
