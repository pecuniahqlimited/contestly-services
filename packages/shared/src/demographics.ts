/**
 * Demographics and the age rule for cash (ADR 0018 §9, decided 18 Dec 2026).
 *
 * Gender, date of birth and state are private: asked once in onboarding ("A bit about you"), once more later for
 * those who skipped, editable in Me, never on a profile or shown to anyone else, used only in aggregate.
 * The age rule lives here and only here: ageStatus() says what a person's answers show, isCashAllowed() reads it,
 * and every cash path asks through packages/db's cashAgeCheck().
 */
import { z } from "zod";
import { AGE_STATUSES, ageOn, lagosToday, type AgeFacts } from "./ageRule.js";

export * from "./ageRule.js";

export const GENDERS = ["male", "female", "prefer_not_to_say"] as const;
export type Gender = (typeof GENDERS)[number];

/** The 36 states, the FCT, and "Outside Nigeria". Ids are stable; STATE_LABELS is what the app shows. */
export const STATES = [
  "abia", "adamawa", "akwa_ibom", "anambra", "bauchi", "bayelsa", "benue", "borno", "cross_river", "delta", "ebonyi", "edo",
  "ekiti", "enugu", "fct", "gombe", "imo", "jigawa", "kaduna", "kano", "katsina", "kebbi", "kogi", "kwara", "lagos", "nasarawa",
  "niger", "ogun", "ondo", "osun", "oyo", "plateau", "rivers", "sokoto", "taraba", "yobe", "zamfara", "outside_nigeria",
] as const;
export type StateId = (typeof STATES)[number];
export const STATE_LABELS: Record<StateId, string> = {
  abia: "Abia", adamawa: "Adamawa", akwa_ibom: "Akwa Ibom", anambra: "Anambra", bauchi: "Bauchi", bayelsa: "Bayelsa", benue: "Benue",
  borno: "Borno", cross_river: "Cross River", delta: "Delta", ebonyi: "Ebonyi", edo: "Edo", ekiti: "Ekiti", enugu: "Enugu",
  fct: "FCT (Abuja)", gombe: "Gombe", imo: "Imo", jigawa: "Jigawa", kaduna: "Kaduna", kano: "Kano", katsina: "Katsina", kebbi: "Kebbi",
  kogi: "Kogi", kwara: "Kwara", lagos: "Lagos", nasarawa: "Nasarawa", niger: "Niger", ogun: "Ogun", ondo: "Ondo", osun: "Osun",
  oyo: "Oyo", plateau: "Plateau", rivers: "Rivers", sokoto: "Sokoto", taraba: "Taraba", yobe: "Yobe", zamfara: "Zamfara",
  outside_nigeria: "Outside Nigeria",
};
export const GENDER_LABELS: Record<Gender, string> = { male: "Male", female: "Female", prefer_not_to_say: "Prefer not to say" };

/** A date of birth more than this many years ago is refused (a typo, not a person). */
export const MAX_AGE_YEARS = 100;
/** Asked at most this many times in all: onboarding, then once more for those who skipped. */
export const DEMOGRAPHICS_MAX_ASKS = 2;

/** 409: a date of birth that has passed a cash check is changed only by an admin. */
export const DATE_OF_BIRTH_LOCKED = "date_of_birth_locked";
/** 422: in the future or more than MAX_AGE_YEARS ago. */
export const DATE_OF_BIRTH_INVALID = "date_of_birth_invalid";

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** A real calendar date as YYYY-MM-DD (no 31 Feb). */
export const isCalendarDate = (s: string) => {
  const m = ISO_DATE.exec(s);
  if (!m) return false;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return dt.getUTCFullYear() === +m[1] && dt.getUTCMonth() === +m[2] - 1 && dt.getUTCDate() === +m[3];
};

/** Null when fine; else why a date of birth can't be saved: in the future, or more than MAX_AGE_YEARS ago. */
export function dateOfBirthProblem(dateOfBirth: string, now: Date = new Date()): "future" | "too_old" | "not_a_date" | null {
  if (!isCalendarDate(dateOfBirth)) return "not_a_date";
  const t = lagosToday(now);
  if (dateOfBirth > t.iso) return "future";
  if (dateOfBirth < `${t.y - MAX_AGE_YEARS}${t.iso.slice(4)}`) return "too_old";
  return null;
}

/** For counts only (GET /admin/insights/demographics). A birth year alone counts as the age reached this year. */
export const AGE_BANDS = ["under_18", "18_24", "25_34", "35_44", "45_plus", "unknown"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];
export function ageBand(f: AgeFacts, now: Date = new Date()): AgeBand {
  const age = f.dateOfBirth ? ageOn(f.dateOfBirth, now) : f.birthYear != null ? lagosToday(now).y - f.birthYear : null;
  if (age == null) return "unknown";
  if (age < 18) return "under_18";
  if (age <= 24) return "18_24";
  if (age <= 34) return "25_34";
  if (age <= 44) return "35_44";
  return "45_plus";
}

/** Where the screen is being shown from: an ask counts towards DEMOGRAPHICS_MAX_ASKS; an edit from Me doesn't. */
export const DEMOGRAPHICS_ASKS = ["onboarding", "second"] as const;
export type DemographicsAsk = (typeof DEMOGRAPHICS_ASKS)[number];

const dateOfBirthField = z.string().refine(isCalendarDate, "a date as YYYY-MM-DD");

/** PATCH /me/demographics. Every field optional; null clears one. `ask` says this was an ask (filled or skipped), so it counts. */
export const demographicsPatchSchema = z.object({
  gender: z.enum(GENDERS).nullable().optional(),
  dateOfBirth: dateOfBirthField.nullable().optional(),
  state: z.enum(STATES).nullable().optional(),
  ask: z.enum(DEMOGRAPHICS_ASKS).optional(),
}).strict();
export type DemographicsPatch = z.infer<typeof demographicsPatchSchema>;

/** GET /me/demographics: the person's own answers, never anyone else's. */
export const myDemographicsSchema = z.object({
  gender: z.enum(GENDERS).nullable(),
  dateOfBirth: z.string().nullable(),
  /** An imported account's birth year, when there's no date of birth. */
  birthYear: z.number().int().nullable(),
  state: z.enum(STATES).nullable(),
  ageStatus: z.enum(AGE_STATUSES),
  /** A date of birth that has passed a cash check: changed only through support. */
  dateOfBirthLocked: z.boolean(),
  /** Whether the app should ask now: onboarding (the step), second (the sheet after a finished party), or null. */
  ask: z.enum(DEMOGRAPHICS_ASKS).nullable(),
});
export type MyDemographics = z.infer<typeof myDemographicsSchema>;

/** app_config "demographics" (admin): whether onboarding shows the step, and when the second ask comes. */
export const demographicsConfigSchema = z.object({
  onboardingStep: z.boolean(),
  /** The second ask, for those who skipped, after this many finished parties (0: never). */
  secondAskAfterFinishedParties: z.number().int().min(0).max(50),
});
export type DemographicsConfig = z.infer<typeof demographicsConfigSchema>;
export const DEFAULT_DEMOGRAPHICS_CONFIG: DemographicsConfig = { onboardingStep: true, secondAskAfterFinishedParties: 1 };
export const adminDemographicsConfigBodySchema = z.object({ config: demographicsConfigSchema, reason: z.string().trim().min(3).max(500) });

/** Whether to ask now, from the answers, the count so far, the config and how many parties they've finished. */
export function demographicsAskNow(a: { answered: boolean; askedCount: number; finishedParties: number }, cfg: DemographicsConfig): DemographicsAsk | null {
  if (a.answered || a.askedCount >= DEMOGRAPHICS_MAX_ASKS) return null;
  if (a.askedCount === 0) return cfg.onboardingStep ? "onboarding" : null;
  return cfg.secondAskAfterFinishedParties > 0 && a.finishedParties >= cfg.secondAskAfterFinishedParties ? "second" : null;
}

/** Admin: one person's demographics (a logged view), and an admin's change with a reason. */
export const adminDemographicsSchema = myDemographicsSchema.omit({ ask: true }).extend({
  askedCount: z.number().int(),
  askedAt: z.string().nullable(),
  dateOfBirthLockedAt: z.string().nullable(),
});
export const adminDemographicsPatchSchema = z.object({
  gender: z.enum(GENDERS).nullable().optional(),
  dateOfBirth: dateOfBirthField.nullable().optional(),
  state: z.enum(STATES).nullable().optional(),
  reason: z.string().trim().min(3).max(500),
}).strict();

/** GET /admin/insights/demographics: counts only, never rows. Signed-up, live people; brands, guests and system accounts left out. */
export const demographicsInsightsSchema = z.object({
  total: z.number().int(),
  byGender: z.record(z.enum([...GENDERS, "unknown"]), z.number().int()),
  byAgeBand: z.record(z.enum(AGE_BANDS), z.number().int()),
  byState: z.record(z.string(), z.number().int()),
});
export type DemographicsInsights = z.infer<typeof demographicsInsightsSchema>;
