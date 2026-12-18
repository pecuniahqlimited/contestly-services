/**
 * TEST-ONLY: the API in-process (app.inject) with sessions injected by `x-test-user: <user id>`, resolved
 * as a real token session would be, so the admin role is really checked (no dev-header pass). Users are
 * written straight to the database with a per-run tag.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { NoCredentials, Unauthorized, type Session } from "@contestly/auth";
import { approveBrand, brands, climbRuns, createBrand, currentLadder, db, insertPartyQuestions, parties, systemActorId, users, type Party, type User } from "@contestly/db";
import { ACT_AS_HEADER, imageKey, lagosDay, type PartyQuestion } from "@contestly/shared";
import { buildApp, type AppOptions } from "../src/app.js";

export const tag = randomBytes(3).toString("hex");

/** `opts`: a test's own rate limits or trusted proxies (the rest of the suite uses .env's, set high for dev). */
export async function testApp(opts: Pick<AppOptions, "limits" | "trust" | "publicConfig"> = {}) {
  const routes: { method: string; url: string }[] = [];
  const app = await buildApp({
    ...opts,
    resolveSession: async (req): Promise<Session> => {
      const id = req.headers["x-test-user"];
      if (typeof id !== "string") throw new NoCredentials();
      const [user] = await db.select().from(users).where(eq(users.id, id));
      if (!user) throw new Unauthorized();
      return { user, via: "token" };
    },
    onRoute: (r) => { for (const method of [r.method].flat()) routes.push({ method, url: r.url }); },
  });
  await app.ready();
  return { app, routes };
}

/** Test people are adults (ADR 0018 §9: cash is 18+) unless a test says otherwise (dateOfBirth: null, or a minor's). */
export const ADULT_DOB = "1990-06-15";

export async function makeUser(name: string, extra: Partial<typeof users.$inferInsert> = {}): Promise<User> {
  const handle = `t${tag}_${name}`.slice(0, 20);
  const [u] = await db.insert(users).values({ handle, displayName: name, email: `${handle}@test.contestly.invalid`, emailVerifiedAt: new Date(), dateOfBirth: ADULT_DOB, ...extra }).returning();
  return u;
}

export const as = (u: { id: string }) => ({ "x-test-user": u.id });

/** `n` valid host-written questions (ADR 0020) for POST /parties: four distinct options, the first one right. */
export const hostQuestions = (n = 3, prefix = "Question"): PartyQuestion[] =>
  Array.from({ length: n }, (_, i) => ({ question: `${prefix} ${i + 1}?`, options: [`Right ${i + 1}`, `Wrong A${i + 1}`, `Wrong B${i + 1}`, `Wrong C${i + 1}`], correctIndex: 0 }));

/** A party written straight to the database gets a playable set (what POST /parties writes): `n` pending questions, question_count to match. */
export async function giveSet(p: Party, n = 3): Promise<Party> {
  return db.transaction(async (tx) => {
    await insertPartyQuestions(tx, p, hostQuestions(n), 0, p.createdByUserId);
    const [row] = await tx.update(parties).set({ questionCount: n }).where(eq(parties.id, p.id)).returning();
    return row;
  });
}

/** A Climb run of theirs that ended today, to challenge someone with (POST /challenges). */
export async function finishedRunToday(u: { id: string }): Promise<string> {
  const { version } = await currentLadder();
  const [run] = await db.insert(climbRuns).values({ userId: u.id, ladderVersion: version, day: lagosDay(), status: "missed", endedAt: new Date() }).returning();
  return run.id;
}

/**
 * A client address no other test will draw: rate-limit buckets live in the shared Valkey and test files run
 * in parallel, so a small pool (254 IPv4 addresses) collides. IPv6 documentation range, 48 random bits.
 */
export const clientAddress = () => `2001:db8:${randomBytes(6).toString("hex").match(/.{4}/g)!.join(":")}::1`;

let brandsMade = 0;
/**
 * A brand owned by `owner` (ADR 0017), made through createBrand. `verified`: its checklist filled in straight in the
 * database, sent for review and approved by the system actor (approveBrand: is_verified, its corner). Returns its account.
 */
export async function makeBrand(owner: User, opts: { verified?: boolean; cashPrizes?: boolean } = {}): Promise<User> {
  const handle = `b${tag}${++brandsMade}`.slice(0, 20);
  const { account } = await createBrand(owner, { name: `Brand ${brandsMade}`, handle, logoEmoji: "🏷️", cashPrizes: opts.cashPrizes ?? false });
  if (opts.verified) {
    await db.update(brands).set({
      registrationNumber: "RC123456", logoKey: imageKey("brand_logo", account.id, randomUUID(), "image/png"), siteUrl: `https://${handle}.example`,
      businessEmail: `${handle}@biz.example`, businessEmailVerifiedAt: new Date(), verificationStatus: "in_review", submittedAt: new Date(),
    }).where(eq(brands.id, account.id));
    await approveBrand(await systemActorId(db as never), account.id, "test brand");
  }
  return (await db.select().from(users).where(eq(users.id, account.id)))[0];
}

/** Headers for a person acting as a brand. */
export const asBrand = (person: { id: string }, brand: { id: string }) => ({ ...as(person), [ACT_AS_HEADER]: brand.id });
