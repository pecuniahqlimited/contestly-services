/**
 * Challenges sim (ADR 0019 as amended by ADR 0020 decision 13), fresh people against the running stack:
 *
 * 1. Ada plays a Climb run (stage 1 cleared) and dares Kemi and Tolu to beat it, with a message: the card in each
 *    DM, pending, Ada's score hidden from them. Kemi plays the same run (the same first round), misses stage 1, and
 *    the card shows both scores; Ada's card shows Kemi finished, and Ada hears Kemi played it (challenge_finished,
 *    batched per challenge, never the score); the head-to-head counts it. Kemi's Climb day, best and streak don't move. Tolu declines: "Not this time", and Ada's challenge is finished.
 * 2. An invite left past its expiry can't be played, reads expired, and the worker's job records it.
 * 3. An expiry outside the admin's range is refused; the range is readable for the app's picker.
 * 4. From a DM or a profile (22 Dec 2026): Ada's runs from today she could challenge with (Kemi, who only played a
 *    challenge run, has none), a for=challenge search marking Bola (a stranger: a request), the card in Bola's
 *    requests; Bola accepts, and now they're each other's people ("you message each other").
 *
 * TEST-ONLY: right answers and the first round's payload are read from Postgres, and an expiry is reached by moving
 * its time there. Run with the stack up: npm run sim:challenges
 */
import { randomBytes } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { climbRounds, db, nudges, runChallengeInvitees, runChallenges } from "@contestly/db";
import { climbQueue } from "@contestly/queue";
import type { NudgeKind } from "@contestly/shared";
import { putBack, api, call, failureCount, ok, playClimbRun, sendChallenge, waitFor } from "./sim-lib.js";

const tag = randomBytes(2).toString("hex");
const [ADA, KEMI, TOLU, BOLA] = ["ada", "kemi", "tolu", "bola"].map((n) => `cs${tag}_${n}`);
const ids = new Map<string, string>();
for (const h of [ADA, KEMI, TOLU, BOLA]) {
  await api(h, "POST", "/me", { displayName: h.split("_")[1], handle: h });
  ids.set(h, (await api(h, "GET", "/me")).id);
}
const id = (h: string) => ids.get(h)!;
const card = (h: string, challengeId: string) => api(h, "GET", `/challenges/${challengeId}`);
const nudged = async (h: string, kind: NudgeKind, challengeId: string) =>
  db.select().from(nudges).where(and(eq(nudges.userId, id(h)), eq(nudges.kind, kind), eq(nudges.refId, challengeId)));
/** Every DM preview the person has, conversations and requests (a stranger's challenge arrives as a request). */
const previews = async (h: string) => [...await api(h, "GET", "/chats"), ...await api(h, "GET", "/chats/requests")].map((t: any) => t.lastMessage).filter(Boolean);
const firstRound = async (runId: string) => (await db.select().from(climbRounds).where(eq(climbRounds.runId, runId)).orderBy(asc(climbRounds.seq)).limit(1))[0];

// ---- 1. a challenge played through ---------------------------------------------------------

console.log("\n1. Ada dares Kemi and Tolu to beat her run");
const sent = await sendChallenge(ADA, [id(KEMI), id(TOLU)], { clearFirst: true, extra: { message: `Beat this, ${tag}` } });
ok(sent.status === 201 && sent.body.state === "pending" && sent.body.challengerResult?.stagesCleared === 1, "Ada's challenge, from a run that cleared stage 1");
const challengeId = sent.body.id as string;
for (const h of [KEMI, TOLU]) {
  ok((await previews(h)).some((m: any) => m.kind === "challenge_card" && m.text === `Beat this, ${tag}`), `the card is in ${h.split("_")[1]}'s DMs, with the message`);
}
const kemiBefore = await card(KEMI, challengeId);
ok(kemiBefore.state === "pending" && kemiBefore.challengerResult === null && kemiBefore.you.canPlay, "Kemi's card: pending, Ada's score hidden");
ok((await nudged(KEMI, "challenge_received", challengeId)).length === 1, "Kemi gets the challenge push");
const homeBefore = await api(KEMI, "GET", "/climb");

const kemiStart = await api(KEMI, "POST", `/challenges/${challengeId}/play`);
const [source] = await db.select().from(runChallenges).where(eq(runChallenges.id, challengeId));
const [adaFirst, kemiFirst] = [await firstRound(source.sourceRunId), await firstRound(kemiStart.run.id)];
ok(adaFirst.gameType === kemiFirst.gameType && JSON.stringify(adaFirst.payload) === JSON.stringify(kemiFirst.payload), "Kemi plays the same first round Ada did");
ok((await call(KEMI, "POST", `/challenges/${challengeId}/play`)).body.error === "challenge_answered", "and only once");
const kemiRun = await playClimbRun(KEMI, kemiStart, 0);
const kemiAfter = await card(KEMI, challengeId);
ok(kemiAfter.state === "finished" && kemiAfter.challengerResult?.stagesCleared === 1 && kemiAfter.invitees.find((i: any) => i.person.id === id(KEMI))?.result?.points === kemiRun.points,
  "once played, Kemi sees both scores");
ok((await card(ADA, challengeId)).invitees.find((i: any) => i.person.id === id(KEMI))?.answer === "finished", "Ada's card shows Kemi finished, with the score");
const heard = await waitFor(async () => (await nudged(ADA, "challenge_finished", challengeId))[0], { tries: 20 });
ok(!!heard && heard.title.endsWith("played your challenge") && (heard.data as any)?.challengeId === challengeId && !/\d/.test(`${heard.title} ${heard.body ?? ""}`),
  `Ada hears Kemi played it (challenge_finished: "${heard?.title}"), never the score`);
ok((await nudged(KEMI, "challenge_finished", challengeId)).length === 0, "Kemi doesn't");
ok((await api(ADA, "GET", `/users/${KEMI}`)).headToHead?.me === 1, "the head-to-head counts it");
const homeAfter = await api(KEMI, "GET", "/climb");
ok(JSON.stringify(homeAfter.today) === JSON.stringify(homeBefore.today) && homeAfter.records.streakDays === homeBefore.records.streakDays,
  "Kemi's Climb day, best and streak don't move for a challenge run");

const declined = await api(TOLU, "POST", `/challenges/${challengeId}/decline`);
ok(declined.card.state === "declined", "Tolu declines");
ok((await previews(ADA)).some((m: any) => m.kind === "challenge_card" && m.text === "Not this time"), "Ada reads Not this time");
ok((await card(ADA, challengeId)).state === "finished", "everyone has answered: Ada's challenge is finished");
ok((await nudged(ADA, "challenge_finished", challengeId)).length === 1, "a decline isn't a finish: still one challenge_finished for Ada");

// ---- 2. an expiry --------------------------------------------------------------------------

console.log("\n2. An invite left too long");
const late = await sendChallenge(ADA, [id(TOLU)]);
await db.update(runChallenges).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(runChallenges.id, late.body.id));
ok((await call(TOLU, "POST", `/challenges/${late.body.id}/play`)).body.error === "challenge_expired", "past its expiry it can't be played");
ok((await card(TOLU, late.body.id)).state === "expired", "and reads expired");
await (await climbQueue().getJob(`challenge-expire-${late.body.id}`))?.promote();
ok(!!(await waitFor(async () => (await db.select().from(runChallengeInvitees).where(eq(runChallengeInvitees.challengeId, late.body.id)))[0]?.expiredAt)), "the worker records it at the expiry");

// ---- 3. the admin's range ------------------------------------------------------------------

console.log("\n3. The expiry range");
const range = await api(ADA, "GET", "/challenges/config");
const tooLong = await sendChallenge(ADA, [id(KEMI)], { extra: { inviteExpiresInMinutes: range.inviteExpiryMinutes.max + 1 } });
ok(tooLong.status === 422 && tooLong.body.error === "challenge_out_of_range", "an expiry past the admin's range is refused");

// ---- 4. from a DM or a profile, and the DM tie -------------------------------------------------

console.log("\n4. Ada challenges Bola from a DM, and they become each other's people");
const adaRuns = await api(ADA, "GET", "/me/climb/runs/challengeable");
ok(adaRuns.runs.length >= 3 && adaRuns.runs.every((r: any, i: number) => i === 0 || r.endedAt <= adaRuns.runs[i - 1].endedAt), `Ada's runs from today to pick from, newest first (${adaRuns.runs.length})`);
ok((await api(KEMI, "GET", "/me/climb/runs/challengeable")).runs.length === 0, "Kemi only played a challenge run: nothing to pick");
const found = await api(ADA, "GET", `/users/search?q=${encodeURIComponent(BOLA)}&for=challenge`);
const bola = found.people.find((p: any) => p.id === id(BOLA));
ok(bola?.challenge?.state === "can_challenge" && bola.messageIsRequest === true && bola.yourPeople === false, "search for=challenge: Bola can be challenged (a stranger: a request)");
const fromDm = await call(ADA, "POST", "/challenges", { runId: adaRuns.runs[0].id, invitees: [id(BOLA)] });
ok(fromDm.status === 201, "Ada challenges Bola with her newest run");
const requests = await api(BOLA, "GET", "/chats/requests");
const thread = requests.find((t: any) => t.lastMessage?.kind === "challenge_card");
ok(!!thread, "the card waits in Bola's requests");
await api(BOLA, "POST", `/chats/${thread.id}/request/accept`);
const bolasPeople = await api(BOLA, "GET", "/me/people");
ok(bolasPeople.people.some((p: any) => p.id === id(ADA) && p.relationship === "you_message_each_other"), "Bola accepted: Ada is one of Bola's people (you message each other)");
ok((await api(ADA, "GET", "/me/people")).people.some((p: any) => p.id === id(BOLA)), "and Bola is one of Ada's");

console.log(failureCount() ? `\n${failureCount()} check(s) failed` : "\nall challenges checks passed");
await putBack();
process.exit(failureCount() ? 1 : 0);
