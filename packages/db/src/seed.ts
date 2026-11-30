/**
 * Demo data. Safe to re-run: the demo users (fixed IDs) are upserted back to their demo state, and the demo
 * corners (seedCorners.ts) are written once. Each run opens four new demo parties, scheduled like any party the API creates: entries
 * and the host's prize go through the ledger, the sealed sets are queued now and the start jobs for startsAt.
 * Parties from earlier runs are left alone; the worker's sweep starts or cancels them once they're overdue.
 * Wallets are append-only: the one-off seed credits are posted once, and each seat or prize is topped up by
 * exactly what it costs, so a demo party's pot was really paid in.
 */
import { randomUUID } from "node:crypto";
import { sql as dsql } from "drizzle-orm";
import { kobo, SPLITS, WELCOME_BONUS_KOBO, DEFAULT_CLIMB_SETTINGS, DEFAULT_PARTY_CONFIG, lagosDay, addDays, DEFAULT_QUESTIONS_CONFIG, type SplitId } from "@contestly/shared";
import { closeQueues, partyQueue, questionsQueue } from "@contestly/queue";
import { db, sql, type Tx } from "./client.js";
import { users, parties, partyPlayers, partyPrizes, chatMessages, appConfig, climbChallenges, brands, brandMembers } from "./schema.js";
import { seedCorners } from "./seedCorners.js";
import * as ledger from "./ledger.js";
import { currentPrizes, savePrizes } from "./climb.js";
import { seedAboutConfigs, seedPartyTemplates, seedSampleTemplates } from "./config.js";
import { joinThread, partyThreadId, systemLine } from "./chat.js";
import { takeSeat } from "./seats.js";
import { devAdminHandles, grantDevAdmins } from "./devAdmins.js";

const uid = (n: number) => `00000000-0000-4000-8000-1000000000${String(n).padStart(2, "0")}`;

/** Credit a demo user exactly `amountKobo` of cash, then spend it the way the API would. */
const topUp = (tx: Tx, userId: string, amountKobo: number, key: string) =>
  ledger.post(tx, { userId, kind: "cash", amountKobo, type: "topup", idempotencyKey: `seed:topup:${key}` });

/** Dev-only weekly Climb prizes, written once if an admin hasn't set any: ₦5,000 / ₦3,000 / ₦2,000, then ₦1,000 for 4th–10th. */
const DEV_WEEKLY_PRIZES = { winners: 10, prizeKobo: [5000, 3000, 2000, ...Array(7).fill(1000)].map(kobo) };

/** Demo Today's challenge, written like an admin would in the console. */
const demoChallenge = [
  { prompt: "Who sang \"Kpolongo\" (2007)?", options: ["2face Idibia", "Olu Maintain", "Faze", "Sound Sultan"], correctIndex: 0 },
  { prompt: "Which group released \"Ihe Neme\"?", options: ["P-Square", "Styl-Plus", "Plantashun Boiz", "Remedies"], correctIndex: 1 },
  { prompt: "\"Yahooze\" was a hit for…", options: ["D'banj", "Olu Maintain", "Timaya", "9ice"], correctIndex: 1 },
  { prompt: "Which label did D'banj and Don Jazzy found?", options: ["Mo' Hits", "Kennis Music", "Chocolate City", "Storm"], correctIndex: 0 },
  { prompt: "\"Gongo Aso\" is by…", options: ["9ice", "Wande Coal", "Asa", "Dagrin"], correctIndex: 0 },
];

const people = [
  { id: uid(1), handle: "tunde", displayName: "Tunde Bakare", avatarEmoji: "🦁", bio: "Football head. I host a party every Friday night.", interests: ["Football", "General knowledge"], isBrand: false, isVerified: false },
  { id: uid(2), handle: "ada.o", displayName: "Ada Obi", avatarEmoji: "🦋", bio: "Law student. Trivia is my cardio.", interests: ["Afrobeats", "History"], isBrand: false, isVerified: false },
  { id: uid(3), handle: "kemz", displayName: "Kemi Adeyemi", avatarEmoji: "🌻", bio: "Nollywood encyclopedia.", interests: ["Nollywood", "Reality TV"], isBrand: false, isVerified: false },
  { id: uid(4), handle: "segunola", displayName: "Segun Ola", avatarEmoji: "⚡", bio: "Engineer by day, quiz goat by night.", interests: ["Tech", "Maths"], isBrand: false, isVerified: false },
  { id: uid(5), handle: "zee", displayName: "Zainab Musa", avatarEmoji: "🌙", bio: "Streaks are a lifestyle.", interests: ["Geography", "Fashion"], isBrand: false, isVerified: false },
  { id: uid(6), handle: "afrobeatsweekly", displayName: "Afrobeats Weekly", avatarEmoji: "🎶", bio: "Official account. The home of Afrobeats.", interests: ["Afrobeats"], isBrand: true, isVerified: true },
  { id: uid(7), handle: "jollofrepublic", displayName: "Jollof Republic", avatarEmoji: "🍛", bio: "Free-entry lunch parties every weekday.", interests: ["Food"], isBrand: true, isVerified: true },
  // The brands' owners (ADR 0017): nobody signs in as a brand; these people act as them (x-act-as).
  { id: uid(8), handle: "funmi", displayName: "Funmi Bello", avatarEmoji: "🎤", bio: "Runs Afrobeats Weekly.", interests: ["Afrobeats"], isBrand: false, isVerified: false },
  { id: uid(9), handle: "chidi", displayName: "Chidi Okeke", avatarEmoji: "🍲", bio: "Runs Jollof Republic.", interests: ["Food"], isBrand: false, isVerified: false },
];
/** Each demo brand, its owner, and what it has on file (verified at seed, as an approval would leave it). */
const BRAND_OWNERS = { afrobeatsweekly: "funmi", jollofrepublic: "chidi" } as const;
const BRAND_FILES = {
  afrobeatsweekly: { lane: "Afrobeats" as const, siteUrl: "https://afrobeatsweekly.example", registrationNumber: "BN1234567", businessEmail: "hello@afrobeatsweekly.example", cashPrizes: false },
  jollofrepublic: { lane: "Food" as const, siteUrl: "https://jollofrepublic.example", registrationNumber: "RC7654321", businessEmail: "team@jollofrepublic.example", cashPrizes: true },
};

const scheduled: { id: string; startsAt: Date }[] = [];
await db.transaction(async (tx) => {
  // Upsert on handle: a dev handle auto-created before seeding keeps its row (and id) but gets the demo profile back.
  // Demo accounts are signed up: a verified (dev) email, like an x-dev-user.
  // A brand's account has no email: it's never signed into (ADR 0017).
  const rows = await tx.insert(users).values(people.map((p) => (p.isBrand ? { ...p, email: null, emailVerifiedAt: null, who: "brand" } : { ...p, email: `${p.handle}@dev.contestly.invalid`, emailVerifiedAt: new Date() }))).onConflictDoUpdate({
    target: users.handle,
    set: { displayName: dsql`excluded.display_name`, avatarEmoji: dsql`excluded.avatar_emoji`, bio: dsql`excluded.bio`, interests: dsql`excluded.interests`, isBrand: dsql`excluded.is_brand`, isVerified: dsql`excluded.is_verified`, email: dsql`excluded.email`, emailVerifiedAt: dsql`excluded.email_verified_at`, isGuest: false, streakDays: 0, lastPlayedOn: null },
  }).returning();
  const by = Object.fromEntries(rows.map((u) => [u.handle, u.id]));

  // The demo brands: their rows (verified, as an approval leaves them) and their owners.
  for (const [brand, owner] of Object.entries(BRAND_OWNERS) as [keyof typeof BRAND_OWNERS, string][]) {
    const files = BRAND_FILES[brand];
    await tx.insert(brands).values({ id: by[brand], createdByUserId: by[owner], ...files, businessEmailVerifiedAt: new Date(), verificationStatus: "verified", decidedAt: new Date() })
      .onConflictDoUpdate({ target: brands.id, set: { ...files, createdByUserId: by[owner], verificationStatus: "verified", businessEmailVerifiedAt: new Date() } });
    await tx.insert(brandMembers).values({ brandId: by[brand], userId: by[owner], role: "owner" }).onConflictDoNothing();
  }

  // Dev admins: DEV_ADMIN_HANDLES (default tunde) pass requireAdmin with a real sign-in too, holding every payment permission.
  await grantDevAdmins(tx, devAdminHandles());

  // Corners (ADR 0012): Tunde's and Afrobeats Weekly's unlocked with posts and followers; Kemi close to unlocking.
  await seedCorners(tx, by);

  for (const u of rows) {
    if (!u.isBrand) await ledger.post(tx, { userId: u.id, kind: "bonus", amountKobo: WELCOME_BONUS_KOBO, type: "welcome_bonus", idempotencyKey: `seed:welcome:${u.id}` });
    if (u.isBrand) await ledger.post(tx, { userId: u.id, kind: "cash", amountKobo: kobo(200_000), type: "topup", idempotencyKey: `seed:brandcash:${u.id}` });
  }

  const soon = (m: number) => new Date(Date.now() + m * 60_000);
  const split = (id: SplitId) => [...SPLITS[id].shares];
  const limits = DEFAULT_PARTY_CONFIG.limits;
  const demoParties = [
    { id: randomUUID(), createdByUserId: by["funmi"], brandId: by["afrobeatsweekly"], title: "Afrobeats 2010s throwback", brief: "2010s Afrobeats — the hits, the artists, the moments that made the decade", category: "Afrobeats", entryKobo: kobo(200), maxPlayers: 10, funding: "pooled" as const, hostPoolKobo: 0, split: split("60_30_10"), limits, visibility: "public" as const, coverColor: "#7B5CFF", coverEmoji: "🎶", questionsStatus: "generating" as const, startsAt: soon(15) },
    { id: randomUUID(), createdByUserId: by["tunde"], brandId: null, title: "Friday night football", brief: "Football: Super Eagles history, Premier League and classic World Cup moments", category: "Football", entryKobo: kobo(500), maxPlayers: 6, funding: "pooled" as const, hostPoolKobo: 0, split: split("70_30"), limits, visibility: "public" as const, coverColor: "#0FA97A", coverEmoji: "⚽", questionsStatus: "generating" as const, startsAt: soon(30) },
    { id: randomUUID(), createdByUserId: by["chidi"], brandId: by["jollofrepublic"], title: "Jollof Republic lunch break", brief: "Nigerian food: dishes, ingredients and which city claims them", category: "Food", entryKobo: 0, maxPlayers: 50, funding: "host" as const, hostPoolKobo: kobo(20_000), split: split("60_30_10"), limits, visibility: "public" as const, coverColor: "#FF8A3D", coverEmoji: "🍛", questionsStatus: "generating" as const, startsAt: soon(60) },
    { id: randomUUID(), createdByUserId: by["funmi"], brandId: by["afrobeatsweekly"], title: "Afrobeats Weekly giveaway", brief: "Afrobeats in the 2020s: the albums, the collaborations and the global hits", category: "Afrobeats", entryKobo: 0, maxPlayers: 30, funding: "host" as const, hostPoolKobo: 0, prizeKind: "product" as const, split: split("60_30_10"), limits, visibility: "public" as const, coverColor: "#E8467C", coverEmoji: "🎧", questionsStatus: "generating" as const, startsAt: soon(90) },
  ];
  const [afro, football, jollof, giveaway] = demoParties;
  await tx.insert(parties).values(demoParties);

  // The host's prize is held up front, as POST /parties does.
  // From the brand's wallet: the brand publicly hosts it (publicHostId).
  await topUp(tx, jollof.brandId!, jollof.hostPoolKobo, `party_fund:${jollof.id}`);
  await ledger.hold(tx, { userId: jollof.brandId!, amountKobo: jollof.hostPoolKobo, type: "party_fund", refType: "party", refId: jollof.id, idempotencyKey: `party_fund:${jollof.id}` });
  // A verified brand's goods: one prize per winning place.
  await tx.insert(partyPrizes).values([
    { partyId: giveaway.id, place: 1, text: "Two tickets to Afro Nation", valueKobo: kobo(250_000) },
    { partyId: giveaway.id, place: 2, text: "Wireless headphones", valueKobo: kobo(60_000) },
    { partyId: giveaway.id, place: 3, text: "An Afrobeats Weekly hoodie" },
  ]);

  // Sealed hosts play, so Tunde holds a seat in his own party; the brands don't.
  const seats = [
    [afro, "kemz"], [afro, "zee"], [afro, "ada.o"],
    [football, "tunde"], [football, "segunola"],
    [jollof, "ada.o"], [jollof, "kemz"],
    [giveaway, "zee"],
  ] as const;
  for (const [p, handle] of seats) {
    if (p.entryKobo) await topUp(tx, by[handle], p.entryKobo, `party_entry:${p.id}:${by[handle]}`);
    await takeSeat(tx, { ...p, prizeKind: p.prizeKind ?? "cash" }, by[handle], p.entryKobo);
  }

  // Each party's chat: the host and seats are members; a few lines in the Afrobeats lobby.
  for (const p of demoParties) {
    const threadId = await partyThreadId(tx, p.id);
    await joinThread(tx, threadId, p.createdByUserId);
    for (const [sp, handle] of seats) if (sp.id === p.id) await joinThread(tx, threadId, by[handle]);
    await systemLine(tx, p.id, "Party is open.");
  }
  const afroThread = await partyThreadId(tx, afro.id);
  const footballThread = await partyThreadId(tx, football.id);
  await tx.insert(chatMessages).values([
    { threadId: afroThread, userId: by["kemz"], text: "Who's ready? 😤" },
    { threadId: afroThread, userId: by["zee"], kind: "sticker", sticker: "🔥" },
    { threadId: afroThread, userId: by["ada.o"], text: "@kemz you're going down this time", mentions: ["kemz"] },
    { threadId: footballThread, userId: by["tunde"], text: "Pot grows with every seat. Bring your people." },
  ]);
  scheduled.push(...demoParties);

  await tx.insert(appConfig).values({ key: "climb", value: DEFAULT_CLIMB_SETTINGS }).onConflictDoUpdate({ target: appConfig.key, set: { value: DEFAULT_CLIMB_SETTINGS, updatedAt: new Date() } });
  if (!(await currentPrizes(tx))) await savePrizes(DEV_WEEKLY_PRIZES, null, tx);
  // Today's challenge for today and tomorrow (Lagos), unless an admin already wrote one for that day.
  const today = lagosDay();
  for (const day of [today, addDays(today, 1)]) {
    await tx.insert(climbChallenges).values({ day, title: "Naija music, 2000s edition", questions: demoChallenge, seconds: DEFAULT_CLIMB_SETTINGS.challengeSeconds, maxPoints: DEFAULT_CLIMB_SETTINGS.challengeMaxPoints }).onConflictDoNothing();
  }
  await tx.insert(appConfig).values({ key: "party", value: DEFAULT_PARTY_CONFIG }).onConflictDoUpdate({ target: appConfig.key, set: { value: DEFAULT_PARTY_CONFIG, updatedAt: new Date() } });
  await seedAboutConfigs(tx); // About you, version 1 of each set (the prototype's questions), unless an admin has saved one
  await seedPartyTemplates(tx); // Party templates, version 1, unless an admin has saved one
  await seedSampleTemplates(tx); // dev only: a few sample templates (ADR 0020), while there are none
  await tx.insert(appConfig).values({ key: "questions", value: DEFAULT_QUESTIONS_CONFIG }).onConflictDoUpdate({ target: appConfig.key, set: { value: DEFAULT_QUESTIONS_CONFIG, updatedAt: new Date() } });
});

// After commit, like the API: the questions service builds each sealed set now, the worker starts each party at startsAt.
const partyJobs = partyQueue();
const questionJobs = questionsQueue();
for (const p of scheduled) {
  await questionJobs.add("generate_set", { kind: "generate_set", partyId: p.id }, { jobId: `generate-set-${p.id}` });
  await partyJobs.add("start", { kind: "start", partyId: p.id }, { delay: Math.max(0, p.startsAt.getTime() - Date.now()), jobId: `start-${p.id}` });
}
await closeQueues(partyJobs, questionJobs);

console.log(`Seeded ${people.length} users and ${scheduled.length} parties starting in 15, 30, 60 and 90 minutes. Try: curl -H 'x-dev-user: tunde' http://localhost:4000/me`);
await sql.end();
