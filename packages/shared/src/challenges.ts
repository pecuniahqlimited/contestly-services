/**
 * Challenges (ADR 0019 as amended by ADR 0020 decision 13): a Climb head-to-head. The challenger dares people to
 * beat a run they played today; each invitee plays that same run (the same rounds, words included) once, any time
 * before the invite expires. Free only. Challenge runs never count towards Climb points, the daily best, the streak
 * or any board; they count for head-to-head and the feed. Nothing here leads with money.
 */
import { z } from "zod";
import { personSchema } from "./person.js";
import { reasonSchema } from "./admin.js";

// ---- config ----------------------------------------------------------------------------

/** An admin-set range for something the challenger picks, with the default the app offers. */
const pickRangeSchema = (outerMin: number, outerMax: number) => z.object({
  min: z.number().int().min(outerMin).max(outerMax),
  max: z.number().int().min(outerMin).max(outerMax),
  default: z.number().int().min(outerMin).max(outerMax),
}).refine((r) => r.min <= r.default && r.default <= r.max, { message: "min ≤ default ≤ max" });
export type PickRange = { min: number; max: number; default: number };

/** app_config "challenges": how long an invitee has to play the run. */
export const challengeConfigSchema = z.object({
  /** Minutes an invite stays open (1–48 hours by default). */
  inviteExpiryMinutes: pickRangeSchema(10, 7 * 24 * 60),
});
export type ChallengeConfig = z.infer<typeof challengeConfigSchema>;
export const DEFAULT_CHALLENGE_CONFIG: ChallengeConfig = {
  inviteExpiryMinutes: { min: 60, max: 48 * 60, default: 24 * 60 },
};
/** PUT /admin/challenges/config { config, reason }: logged with the reason. */
export const adminChallengeConfigUpdateSchema = z.object({ config: challengeConfigSchema, reason: reasonSchema });

/** The most people one challenge asks. */
export const CHALLENGE_MAX_INVITEES = 19;
export const CHALLENGE_MESSAGE_MAX_CHARS = 140;

// ---- errors ----------------------------------------------------------------------------

/** 403: this person can't be challenged (the DM rule refuses, blocked, a brand, a guest, banned). details: { userId, reason? } (reason: CHALLENGE_REFUSALS, when it's one of those). */
export const CANNOT_CHALLENGE = "cannot_challenge";
/** 422: the expiry is outside the admin's range. details: { field, min, max }. */
export const CHALLENGE_OUT_OF_RANGE = "challenge_out_of_range";
/**
 * 422: this run can't be a challenge. details: { reason }: not_ended (still being played), not_today (played on an
 * earlier Lagos day), challenge_run (itself a challenge run).
 */
export const CHALLENGE_RUN_NOT_ALLOWED = "challenge_run_not_allowed";
export const CHALLENGE_RUN_REFUSALS = ["not_ended", "not_today", "challenge_run"] as const;
/** 409: the invite expired before this answer. */
export const CHALLENGE_EXPIRED = "challenge_expired";
/** 409: already played or declined. details: { answer }. */
export const CHALLENGE_ANSWERED = "challenge_answered";
/** 429: the daily send limit (social config challengesPerDay). */
export const TOO_MANY_CHALLENGES = "too_many_challenges";

/** The card's line on a decline. */
export const CHALLENGE_DECLINED_LINE = "Not this time";

// ---- creating ---------------------------------------------------------------------------

/** POST /challenges: dare these people to beat one of your runs from today. The expiry defaults to the admin's default. */
export const createChallengeSchema = z.object({
  runId: z.string().uuid(),
  invitees: z.array(z.string().uuid()).min(1).max(CHALLENGE_MAX_INVITEES).refine((ids) => new Set(ids).size === ids.length, { message: "each invitee once" }),
  inviteExpiresInMinutes: z.number().int().optional(),
  message: z.string().trim().min(1).max(CHALLENGE_MESSAGE_MAX_CHARS).optional(),
});
export type CreateChallengeInput = z.infer<typeof createChallengeSchema>;

/** The expiry outside its range, or null: the server's check, and the app's explanation. */
export function challengeRangeProblem(minutes: number, cfg: ChallengeConfig) {
  const range = cfg.inviteExpiryMinutes;
  return minutes < range.min || minutes > range.max ? { field: "inviteExpiresInMinutes" as const, min: range.min, max: range.max } : null;
}

// ---- the card --------------------------------------------------------------------------

/**
 * The states, for an invitee's answer and for the card: pending (not played yet, before the expiry), accepted (their
 * challenge run is going), declined, finished (their run ended), expired (the invite ran out unplayed; the worker
 * records it at the expiry, and a read past the expiry says so even before it has).
 */
export const CHALLENGE_STATES = ["pending", "accepted", "declined", "finished", "expired"] as const;
export type ChallengeState = (typeof CHALLENGE_STATES)[number];
export const CHALLENGE_ANSWERS = CHALLENGE_STATES;
export type ChallengeAnswer = ChallengeState;

/** An invitee's answer, from what's stored: declined, the run they started (and whether it's still going), the expiry. */
export function challengeAnswer(i: { declined: boolean; expired: boolean; run: { active: boolean } | null }, expiresAt: Date, now: Date): ChallengeAnswer {
  if (i.declined) return "declined";
  if (i.run) return i.run.active ? "accepted" : "finished";
  return i.expired || now >= expiresAt ? "expired" : "pending";
}

/**
 * The challenge's own state, as the challenger sees it: pending while anyone may still play or is playing; then
 * finished if anyone finished, declined if everyone declined, else expired.
 */
export function challengeState(answers: readonly ChallengeAnswer[]): ChallengeState {
  if (answers.some((a) => a === "pending" || a === "accepted")) return "pending";
  if (answers.some((a) => a === "finished")) return "finished";
  return answers.length && answers.every((a) => a === "declined") ? "declined" : "expired";
}

/** A run's result as the card shows it: how far it got, its points, and how long it took (start to end). */
export const challengeResultSchema = z.object({ stagesCleared: z.number().int(), points: z.number().int(), timeMs: z.number().int() });
export type ChallengeResult = z.infer<typeof challengeResultSchema>;

/**
 * GET /me/climb/runs/challengeable: the runs you could challenge people with now: yours, ended, played today (Lagos),
 * not challenge runs; newest first. Empty when there are none (the app suggests a run).
 */
export const challengeableRunSchema = challengeResultSchema.extend({
  id: z.string().uuid(),
  /** The ladder's stage count, for "stage 3 of 5". */
  stageCount: z.number().int(),
  endedAt: z.string().datetime(),
});
export type ChallengeableRun = z.infer<typeof challengeableRunSchema>;
export const challengeableRunsResponseSchema = z.object({ day: z.string(), runs: z.array(challengeableRunSchema) });
export type ChallengeableRunsResponse = z.infer<typeof challengeableRunsResponseSchema>;

/** Who did better: the challenger's run against an invitee's. More points, then less total time; equal in both is a tie. */
export function challengeOutcome(challenger: Pick<ChallengeResult, "points" | "timeMs">, invitee: Pick<ChallengeResult, "points" | "timeMs">): "challenger" | "invitee" | "tie" {
  if (invitee.points !== challenger.points) return invitee.points > challenger.points ? "invitee" : "challenger";
  if (invitee.timeMs !== challenger.timeMs) return invitee.timeMs < challenger.timeMs ? "invitee" : "challenger";
  return "tie";
}

/**
 * GET /challenges/:id, for the challenger and the people asked (404 for anyone else). A viewer who hasn't played sees
 * who has finished, never scores (null): the challenger always sees them; an invitee once their own run has ended.
 */
export const challengeCardSchema = z.object({
  id: z.string().uuid(),
  message: z.string().nullable(),
  challenger: personSchema,
  /** How many stages the run has (the ladder it was played on). */
  stageCount: z.number().int(),
  /** The challenger's run; null until the viewer has played. */
  challengerResult: challengeResultSchema.nullable(),
  state: z.enum(CHALLENGE_STATES),
  /** The server's clock, so time left is counted from the same now. */
  now: z.string().datetime(),
  expiresAt: z.string().datetime(),
  invitees: z.array(z.object({
    person: personSchema,
    answer: z.enum(CHALLENGE_ANSWERS),
    /** Their run once finished; null before, and until the viewer has played. */
    result: challengeResultSchema.nullable(),
  })),
  you: z.object({
    role: z.enum(["challenger", "invitee"]),
    /** The invitee's own answer; null for the challenger. */
    answer: z.enum(CHALLENGE_ANSWERS).nullable(),
    /** Pending and in time: POST /challenges/:id/play starts the run, /decline says no. */
    canPlay: z.boolean(),
    /** The viewer's challenge run (playing or played): follow it at GET /climb/runs/:id. */
    runId: z.string().uuid().nullable(),
  }),
});
export type ChallengeCard = z.infer<typeof challengeCardSchema>;

/** A challenge's card, the API path (relative to the API's base): GET it for the whole card. */
export const challengeCardPath = (id: string) => `/challenges/${id}`;

/**
 * A challenge card line's flag (the `challenge` on a chat line of kind challenge_card): which challenge, its state
 * from the viewer's side (an invitee's own answer, else the challenge's state), and where the whole card is. Null on
 * every other line.
 */
export const challengeCardFlagSchema = z.object({ id: z.string().uuid(), state: z.enum(CHALLENGE_STATES), cardUrl: z.string() });
export type ChallengeCardFlag = z.infer<typeof challengeCardFlagSchema>;

/** POST /challenges/:id/decline: "Not this time" on the card; a repeat is replayed. */
export const challengeDeclineSchema = z.object({ replayed: z.boolean(), card: challengeCardSchema });

// ---- the console ------------------------------------------------------------------------

/** GET /admin/challenges: the newest first, paged by `before` (a challenge id). */
export const adminChallengesQuerySchema = z.object({ before: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
export const adminChallengeRowSchema = z.object({
  id: z.string().uuid(),
  challenger: personSchema,
  challengerResult: challengeResultSchema,
  state: z.enum(CHALLENGE_STATES),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  invitees: z.array(z.object({ person: personSchema, answer: z.enum(CHALLENGE_ANSWERS), result: challengeResultSchema.nullable() })),
});
export type AdminChallengeRow = z.infer<typeof adminChallengeRowSchema>;
export const adminChallengesPageSchema = z.object({ challenges: z.array(adminChallengeRowSchema), before: z.string().uuid().nullable() });
export type AdminChallengesPage = z.infer<typeof adminChallengesPageSchema>;
