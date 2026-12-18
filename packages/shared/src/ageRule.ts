/**
 * The age rule for cash (ADR 0018 §9), and only the rule: no zod, so the app's startup can take it (the root exports
 * it) without the demographics schemas (the ./demographics subpath, which re-exports this).
 */

/** Adults only for cash. */
export const CASH_MIN_AGE = 18;

/**
 * adult: 18 or older. minor: under 18. unknown: no date of birth or birth year.
 * confirm_needed: only a birth year (an imported account) that makes them 18 sometime this year, so they may be 17 today.
 */
export const AGE_STATUSES = ["adult", "minor", "unknown", "confirm_needed"] as const;
export type AgeStatus = (typeof AGE_STATUSES)[number];

/** 403 codes for a cash action refused by age: the app shows the date-of-birth sheet, or the under-18 line. */
export const AGE_CONFIRMATION_REQUIRED = "age_confirmation_required";
export const AGE_RESTRICTED = "age_restricted";
export type AgeRefusal = typeof AGE_CONFIRMATION_REQUIRED | typeof AGE_RESTRICTED;

const LAGOS_OFFSET_MS = 60 * 60 * 1000;
/** Today's date in Lagos (no daylight saving): what "a birthday today" is measured against. */
export const lagosToday = (now: Date) => {
  const d = new Date(now.getTime() + LAGOS_OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), iso: d.toISOString().slice(0, 10) };
};

/** Full years old on Lagos's today. Born 29 Feb: a birthday on 1 Mar in other years. */
export function ageOn(dateOfBirth: string, now: Date = new Date()): number {
  const [y, m, d] = dateOfBirth.split("-").map(Number);
  const t = lagosToday(now);
  const hadBirthday = t.m > m || (t.m === m && t.d >= d);
  return t.y - y - (hadBirthday ? 0 : 1);
}

export interface AgeFacts { dateOfBirth?: string | null; birthYear?: number | null }

/** What a person's answers say about their age today (Africa/Lagos). A date of birth wins over an imported birth year. */
export function ageStatus(f: AgeFacts, now: Date = new Date()): AgeStatus {
  if (f.dateOfBirth) return ageOn(f.dateOfBirth, now) >= CASH_MIN_AGE ? "adult" : "minor";
  if (f.birthYear == null) return "unknown";
  const turnsThisYear = lagosToday(now).y - f.birthYear;
  if (turnsThisYear > CASH_MIN_AGE) return "adult"; // 19 or more this year: 18 at least today
  if (turnsThisYear < CASH_MIN_AGE) return "minor"; // 17 at most this year
  return "confirm_needed";
}

/** Cash (prize parties, hosting one, Climb cash prizes, withdrawals) is for adults only. */
export const isCashAllowed = (s: AgeStatus) => s === "adult";

/** Why a cash action is refused by age, or null when it isn't. */
export const ageRefusal = (s: AgeStatus): AgeRefusal | null => (isCashAllowed(s) ? null : s === "minor" ? AGE_RESTRICTED : AGE_CONFIRMATION_REQUIRED);
