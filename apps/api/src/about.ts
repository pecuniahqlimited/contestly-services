/**
 * About you (ADR 0009): a person's answers are checked against the version they were given, stored
 * with it, and turned into lanes and an archetype here. Changing the config never reaches back into
 * these rows; editing from Me answers the current version.
 */
import { eq } from "drizzle-orm";
import { aboutConfigVersion, currentAboutConfig, db, offeredLaneNames, users, type AboutConfigRow, type Tx, type User } from "@contestly/db";
import {
  answerProblems, canonicalAnswers, deriveAbout, meAboutSchema, prefillAnswers, type AboutAnswers, type AboutAudience, type AboutVersion, type MeAbout, type OnboardingPatch, type Who,
} from "@contestly/shared";
import { httpError } from "./httpError.js";

/** Which set someone answers: brands the brand one, everyone else (not asked yet included) the person one. */
export const audienceOf = (who: string | null): AboutAudience => (who === "brand" ? "brand" : "person");

/** A version as the app gets it, with the offered lanes a lanes question lists. */
export const aboutView = async (row: AboutConfigRow, lanes?: string[]): Promise<AboutVersion> =>
  ({ audience: row.audience, version: row.version, config: row.config, createdAt: row.createdAt.toISOString(), lanes: lanes ?? (await offeredLaneNames()) });

/**
 * PATCH /me/onboarding: who's playing and/or About you answers, all or nothing. The user row is locked
 * so two edits at once apply one after the other; rejected answers roll back a `who` sent with them.
 */
export function updateOnboarding(userId: string, patch: OnboardingPatch): Promise<User> {
  return db.transaction(async (tx) => {
    let [u] = await tx.select().from(users).where(eq(users.id, userId)).for("update");
    if (patch.who) u = await setWho(tx, u, patch.who);
    if (patch.about) u = await answerAbout(tx, u, patch.about.version, patch.about.answers);
    return u;
  });
}

/** Answers against `version` of the user's set: refused (422) unless complete and valid; then stored with what they give. */
async function answerAbout(tx: Tx, u: User, version: number, answers: AboutAnswers): Promise<User> {
  const audience = audienceOf(u.who);
  const row = await aboutConfigVersion(audience, version, tx);
  if (!row) throw httpError(422, "unknown_about_version");
  // A lanes question lists the lanes offered now, whatever the version (the lanes config isn't part of it).
  const offered = await offeredLaneNames(tx);
  const fixed = canonicalAnswers(row.config, answers, offered);
  const problems = answerProblems(row.config, fixed, offered);
  if (problems.length) throw httpError(422, "invalid_answers", problems);
  // With a lanes question, the lanes are exactly the picks there; other options' lanes only pre-ticked it.
  const { lanes, archetype } = deriveAbout(audience, row.config, fixed);
  answers = fixed;
  const [saved] = await tx.update(users)
    .set({ aboutAudience: audience, aboutVersion: version, aboutAnswers: answers, aboutAnsweredAt: new Date(), archetype, interests: lanes })
    .where(eq(users.id, u.id)).returning();
  return saved;
}

/**
 * Who's playing. Switching between person and brand means a different About you set, so answers to
 * the other set (and the archetype they gave) are cleared; lanes stay.
 */
async function setWho(tx: Tx, u: User, who: Who): Promise<User> {
  const otherSet = u.aboutAudience !== null && u.aboutAudience !== audienceOf(who);
  const [saved] = await tx.update(users)
    .set({ who, ...(otherSet ? { aboutAudience: null, aboutVersion: null, aboutAnswers: null, aboutAnsweredAt: null, archetype: null } : {}) })
    .where(eq(users.id, u.id)).returning();
  return saved;
}

/** GET /me/onboarding: their answers and version, what they gave, and the current set to edit against. */
export async function meAbout(u: User): Promise<MeAbout> {
  const audience = audienceOf(u.who);
  const [current, offered] = await Promise.all([currentAboutConfig(audience), offeredLaneNames()]);
  const answered = u.aboutVersion !== null && u.aboutAnswers && u.aboutAnsweredAt
    ? { version: u.aboutVersion, answers: u.aboutAnswers, answeredAt: u.aboutAnsweredAt.toISOString() } : null;
  // A lanes question they never saw starts from their lanes as they stand, so it isn't a new question for them.
  const prefill = prefillAnswers(current.config, answered?.answers ?? null, { offered, lanes: u.interests });
  return meAboutSchema.parse({
    audience, answered, lanes: u.interests, archetype: u.archetype, current: await aboutView(current, offered), prefill,
    hasNewQuestions: !!answered && answered.version !== current.version && answerProblems(current.config, prefill, offered).length > 0,
  });
}
