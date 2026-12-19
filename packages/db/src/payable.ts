/**
 * Who money can reach. Decided here only; every payout and withdrawal asks these.
 */
import { eq } from "drizzle-orm";
import type { WithdrawBlockReason } from "@contestly/shared";
import { ageRefusal, ageStatus, type AgeRefusal, type AgeStatus } from "@contestly/shared/demographics";
import type { Tx } from "./client.js";
import { users, type User } from "./schema.js";

/** Cash can be paid to a signed-up account with a verified email: never a guest, a system account or a deleted one. */
export const canBePaidCash = (u: Pick<User, "isSystem" | "isGuest" | "emailVerifiedAt" | "deletedAt">) =>
  !u.isSystem && !u.isGuest && !u.deletedAt && !!u.emailVerifiedAt;

type AgeFields = Pick<User, "dateOfBirth" | "birthYear">;

/** What this person's answers say about their age today (ageStatus in shared, the one rule). */
export const userAgeStatus = (u: AgeFields, now = new Date()): AgeStatus => ageStatus({ dateOfBirth: u.dateOfBirth, birthYear: u.birthYear }, now);

/**
 * The age gate every cash action passes through (ADR 0018 §9): joining or hosting a prize party, a Climb cash prize,
 * a withdrawal. Null when they're an adult; else 403's code, age_restricted (a minor) or age_confirmation_required
 * (no date of birth, or a birth year that makes them 18 this year). Pure: callers that act on a pass call cashAgeCheck.
 */
export const cashAgeRefusal = (u: AgeFields, now = new Date()): AgeRefusal | null => ageRefusal(userAgeStatus(u, now));

/**
 * The gate with its consequence: throws 403 with the refusal; on a pass that rested on a date of birth, locks it
 * (from then on only an admin changes it). Pass the transaction the cash action runs in.
 */
export async function cashAgeCheck(tx: Tx, u: AgeFields & Pick<User, "id" | "dateOfBirthLockedAt">, now = new Date()): Promise<void> {
  const refused = cashAgeRefusal(u, now);
  if (refused) throw Object.assign(new Error(refused), { statusCode: 403 });
  if (u.dateOfBirth && !u.dateOfBirthLockedAt) await tx.update(users).set({ dateOfBirthLockedAt: now }).where(eq(users.id, u.id));
}

type BanFields = Pick<User, "bannedAt"> & Partial<Pick<User, "bannedUntil">>;

/**
 * Banned or suspended by an admin (assertNotBanned refuses them at every door). A suspension counts until its
 * end, even before the worker's sweep has lifted it (ADR 0014).
 */
export const isBanned = (u: BanFields, now = new Date()) => !!u.bannedAt && (!u.bannedUntil || u.bannedUntil > now);

/**
 * A wallet nothing goes into or out of (ADR 0014): a banned or suspended account. Cash stays where it is.
 * Asked by every withdrawal (at request and again before it's sent), top-up creation and taking a seat.
 */
export const isWalletFrozen = (u: BanFields) => isBanned(u);

/** Withdrawals frozen by payments itself: a payout we reversed was paid after all, until an admin resolves it (ADR 0013). */
export const isUnderPaymentReview = (u: Pick<User, "withdrawalsFrozenAt">) => !!u.withdrawalsFrozenAt;

type WithdrawFields = Pick<User, "isSystem" | "isGuest" | "emailVerifiedAt" | "deletedAt" | "phoneVerifiedAt" | "bannedAt" | "withdrawalsFrozenAt"> & AgeFields & Partial<Pick<User, "isBrand">>;

/**
 * What the user row doesn't say: what they owe (ledger.owedKobo), whether a verified phone is asked for, and whether
 * a deleted account with their email or phone had a payment issue an admin hasn't cleared for this account
 * (withdrawContext in payments, which reads the phone switch: this module reads no config).
 */
export interface WithdrawContext {
  owedKobo: number;
  /** app_config "phone" is on: a person needs a verified number to withdraw. Off at launch (18 Dec 2026). */
  phoneRequired: boolean;
  linkedIssue?: boolean;
  /** A withdrawal block from the old app no two admins have cleared yet (withdrawal_blocks, ADR 0022). */
  withdrawalBlocked?: boolean;
  /** A brand's account (ADR 0017 §8): whether it's verified, and why its owner couldn't withdraw as a person (null: they could). */
  brand?: { verified: boolean; ownerBlock: WithdrawBlockReason | null };
}

/** Why this account can't withdraw, or null if it can. The app shows the reason (withdraw_not_allowed). */
export function withdrawBlockReason(u: WithdrawFields, ctx: WithdrawContext): WithdrawBlockReason | null {
  if (u.isSystem) return "system";
  if (u.isGuest) return "guest";
  if (u.deletedAt) return "deleted";
  if (u.isBrand) {
    // A brand has no email or phone of its own: it must be verified, and its owner must pass a person's checks,
    // so a brand's payout still reaches one real person (ADR 0017 §8).
    if (!ctx.brand?.verified) return "brand_unverified";
    if (ctx.brand.ownerBlock) return "owner_cannot_withdraw";
  } else {
    if (!u.emailVerifiedAt) return "email_unverified";
    if (ctx.phoneRequired && !u.phoneVerifiedAt) return "phone_unverified";
    const age = cashAgeRefusal(u);
    if (age) return age;
  }
  if (isWalletFrozen(u)) return "frozen";
  if (isUnderPaymentReview(u)) return "payment_review";
  if (ctx.owedKobo > 0) return "amount_owed";
  if (ctx.linkedIssue) return "linked_payment_issue";
  if (ctx.withdrawalBlocked) return "withdrawal_blocked";
  return null;
}

/** Withdrawing cash: a payable account none of withdrawBlockReason's checks refuse (a verified phone only while app_config "phone" is on). */
export const canWithdraw = (u: WithdrawFields, ctx: WithdrawContext) => (u.isBrand || canBePaidCash(u)) && withdrawBlockReason(u, ctx) === null;
