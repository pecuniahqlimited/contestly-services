/**
 * Accounts and onboarding: sign-in, guests, who's playing and where onboarding ends, phone and contacts.
 * The app and the API both use these, so a number is hashed and an email normalised the same way
 * on both sides (ADR 0006).
 */
import { z } from "zod";
import { ARCHETYPES } from "./about.js";

// ---------------------------------------------------------------- errors

/** A guest tried something only an account can do (money, boards, profiles, creating parties). */
export const SIGN_UP_REQUIRED = "sign_up_required";
/** 401: no session, or a token that doesn't verify (bad, expired, another project). Sign in again. */
export const UNAUTHORIZED = "unauthorized";
/**
 * 401: the token is valid but its account no longer exists (deleted, or a cleaned-up guest). The app
 * should sign out of Firebase and start a fresh anonymous session; retrying with this token never works.
 */
export const ACCOUNT_GONE = "account_gone";
/** 400: the request said its body was JSON (content-type: application/json) and it wasn't. An empty body is fine. */
export const INVALID_JSON = "invalid_json";

// ---------------------------------------------------------------- email

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const emailSchema = z.string().trim().max(254).regex(EMAIL_RE, "not an email").transform((e) => e.toLowerCase());

/** The account key: lowercase. Two spellings of the same address are one account. */
export const accountEmail = (email: string) => email.trim().toLowerCase();

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

/**
 * One person's mailbox, however it's spelled: lowercase, and for Gmail the dots and any +tag dropped
 * (Gmail delivers a.b+x@gmail.com to ab@gmail.com), with googlemail.com folded into gmail.com. The key
 * a sign-up bonus will be granted once per, when there is one (open question 5).
 */
export function normaliseEmail(email: string): string {
  const lower = accountEmail(email);
  const at = lower.lastIndexOf("@");
  const local = lower.slice(0, at), domain = lower.slice(at + 1);
  if (!GMAIL_DOMAINS.has(domain)) return lower;
  return `${local.split("+")[0].replaceAll(".", "")}@gmail.com`;
}

export const EMAIL_CODE_LENGTH = 6;
export const EMAIL_CODE_TTL_SECONDS = 10 * 60;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_RESEND_SECONDS = 30;

export const emailStartSchema = z.object({ email: emailSchema });
export const emailVerifySchema = z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/, "six digits") });

/**
 * Which account a sign-in landed on: the guest's own, now signed up; an account that already existed; or,
 * signing in with no session (no guest to upgrade), a new account made for the email.
 */
export const SIGN_IN_ACCOUNTS = ["upgraded", "existing", "created"] as const;
export type SignInAccount = (typeof SIGN_IN_ACCOUNTS)[number];

/** POST /auth/email/verify and /auth/exchange. */
export const signInResultSchema = z.object({
  /** Sign in to Firebase with this (signInWithCustomToken). */
  customToken: z.string().min(1),
  account: z.enum(SIGN_IN_ACCOUNTS),
});
export type SignInResult = z.infer<typeof signInResultSchema>;

/** POST /auth/email/start (and /me/email/start). */
export const emailStartResponseSchema = z.object({ sent: z.literal(true), expiresInSeconds: z.number().int(), resendAfterSeconds: z.number().int() });

/**
 * Adding an email to a signed-up account that has no verified one (POST /me/email/start and /verify, the
 * same code flow and limits as sign-in). 409 email_in_use: another account has it (whose isn't said).
 * 409 email_already_verified: changing a verified email isn't possible yet.
 */
export const EMAIL_IN_USE = "email_in_use";
export const EMAIL_ALREADY_VERIFIED = "email_already_verified";
export const addEmailResponseSchema = z.object({ email: emailSchema, emailVerifiedAt: z.string() });
export type AddEmailResponse = z.infer<typeof addEmailResponseSchema>;

// ---------------------------------------------------------------- Google and Apple (system browser + one-time code)

export const OAUTH_PROVIDERS = ["google", "apple"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

/** Identity providers an account can be reached by. "supabase" arrives with the migration (row 11b). */
export const IDENTITY_PROVIDERS = ["firebase", ...OAUTH_PROVIDERS] as const;
export type IdentityProvider = (typeof IDENTITY_PROVIDERS)[number];

/** The one-time code the deep link carries lives this long, and works once. */
export const AUTH_EXCHANGE_TTL_SECONDS = 60;
/** The provider round trip (state, nonce, PKCE) must finish within this. */
export const OAUTH_STATE_TTL_SECONDS = 10 * 60;

const base64url = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
export const oauthStartSchema = z.object({
  provider: z.enum(OAUTH_PROVIDERS),
  /** Where the browser comes back to: one of the API's allowed return URLs (contestly://auth, https://play…/auth). */
  returnTo: z.string().min(1).max(200),
  /** The app's PKCE challenge: base64url(SHA-256(verifier)). The verifier is sent only to /auth/exchange. */
  challenge: base64url,
});
export const authExchangeSchema = z.object({ code: base64url, verifier: base64url });
/** POST /auth/oauth/start: where to open the system browser. */
export const oauthStartResponseSchema = z.object({ url: z.string().url() });

/**
 * app_config "sign_in": which of Google and Apple the app offers. The email code is always on and isn't a
 * switch. Both off by default and at launch (decided 10 Dec 2026, ADR 0018 §4); the routes refuse a method
 * that's off (`sign_in_method_off`), so hiding the buttons is never the only guard.
 */
export const signInMethodsSchema = z.object({ google: z.boolean(), apple: z.boolean() });
export type SignInMethods = z.infer<typeof signInMethodsSchema>;
export const DEFAULT_SIGN_IN_METHODS: SignInMethods = { google: false, apple: false };
/** 403 from /auth/oauth/* and /auth/exchange: that provider is switched off. details: { provider }. */
export const SIGN_IN_METHOD_OFF = "sign_in_method_off";
/** 400 from PUT /admin/sign-in-methods: Google on needs Apple on (App Store Review Guideline 4.8). */
export const APPLE_REQUIRED_WITH_GOOGLE = "apple_required_with_google";
/** Why these methods can't be saved, or null. The one place the 4.8 rule lives; the console uses it to explain. */
export const signInMethodsProblem = (m: SignInMethods): typeof APPLE_REQUIRED_WITH_GOOGLE | null =>
  m.google && !m.apple ? APPLE_REQUIRED_WITH_GOOGLE : null;
/** The stored document: the methods and a version, one more on every save (each save is in the admin log with its reason). */
export const signInConfigSchema = signInMethodsSchema.extend({ version: z.number().int().min(0) });
export type SignInConfig = z.infer<typeof signInConfigSchema>;
export const DEFAULT_SIGN_IN_CONFIG: SignInConfig = { ...DEFAULT_SIGN_IN_METHODS, version: 0 };

// ---------------------------------------------------------------- onboarding

/** Who's playing: a person, or a brand. Picks which About you set they answer. */
export const WHO = ["person", "brand"] as const;
export type Who = (typeof WHO)[number];

/** Guests are named "Guest" with a handle nobody chooses; the Profile screen replaces both. */
export const GUEST_HANDLE_PREFIX = "guest_";
export const guestNameSchema = z.object({ displayName: z.string().trim().min(2).max(40) });

export const onboardingInviteSchema = z.object({ partyId: z.string().uuid().nullable() });

/** GET /onboarding (and PATCH /me/onboarding, PUT /onboarding/invite): what onboarding has, and where it goes next. */
export const onboardingStateSchema = z.object({
  signedUp: z.boolean(),
  /** Null until asked: no pick is asked twice. */
  who: z.enum(WHO).nullable(),
  /** The About you version answered; null until then. GET /me/onboarding has the answers. */
  aboutVersion: z.number().int().nullable(),
  lanes: z.array(z.string()),
  /** What Home leads with (grinder: The Climb). Brands are host. Null before About you. */
  archetype: z.enum(ARCHETYPES).nullable(),
  profileDone: z.boolean(),
  /** The staked invite opened before sign-up, so onboarding ends in its lobby. */
  invite: z.object({
    partyId: z.string().uuid(), status: z.string(), staked: z.boolean(), entryKobo: z.number().int(), joined: z.boolean(), canAfford: z.boolean(),
  }).nullable(),
  next: z.enum(["home", "lobby"]),
});
export type OnboardingState = z.infer<typeof onboardingStateSchema>;

// ---------------------------------------------------------------- deleting an account (ADR 0010)

/**
 * A soft delete: the row, its id and the ledger stay so the account can always be traced; everything
 * people see of it goes. The live handle becomes this prefix plus part of the id, the name and face the
 * ones below, so past chat lines and results read "Deleted player" with no per-screen rule.
 */
export const DELETED_HANDLE_PREFIX = "deleted_";
export const DELETED_DISPLAY_NAME = "Deleted player";
export const DELETED_AVATAR_EMOJI = "👤";

/** Deleting needs a sign-in (email code, Google or Apple) to the same account this recently. */
export const REVERIFY_WINDOW_SECONDS = 5 * 60;

export const DELETION_REASONS = ["not_using", "too_many_notifications", "privacy", "another_account", "other"] as const;
export type DeletionReason = (typeof DELETION_REASONS)[number];

/** 403: sign in again (email code, Google or Apple) first; then DELETE /me within REVERIFY_WINDOW_SECONDS. */
export const REVERIFY_REQUIRED = "reverify_required";
/** 409: there's cash in the wallet: withdraw it first. */
export const CASH_BALANCE = "cash_balance";
/** 409: a withdrawal hasn't finished (if it fails, the money comes back to this wallet). */
export const WITHDRAWAL_IN_PROGRESS = "withdrawal_in_progress";
/** 409: seated in or hosting a party that hasn't finished or been cancelled. */
export const ACTIVE_PARTY = "active_party";
/** 409: money is owed from a duplicate payout (ADR 0013). */
export const AMOUNT_OWED = "amount_owed";
/** 409: a duplicate payout is still being worked out (a contradiction open, money held for it). */
export const PAYMENT_ISSUE = "payment_issue";
/** 409: one of the last two payments admins who can change payments settings (ADR 0013): another admin takes over first. */
export const CONFIG_HOLDER_FLOOR_BLOCKER = "config_holder_floor";
/** 409: owns a live brand (ADR 0017): hand it over or delete it first. */
export const OWNS_BRAND = "owns_brand";
/** The last super admin: another super admin first (decided 19 Dec 2026). */
export const LAST_SUPER_ADMIN_BLOCKER = "last_super_admin";
/** What the app shows for each blocker. */
export const DELETION_BLOCKER_MESSAGES = {
  [CASH_BALANCE]: "Withdraw your cash first",
  [WITHDRAWAL_IN_PROGRESS]: "Wait for your withdrawal to finish",
  [ACTIVE_PARTY]: "Leave or cancel your open parties first",
  [AMOUNT_OWED]: "You owe money from a duplicate payout. Contact support",
  [PAYMENT_ISSUE]: "You have an open payment issue. Contact support",
  [CONFIG_HOLDER_FLOOR_BLOCKER]: "You're one of the last two payments admins. Ask another admin to take over first",
  [OWNS_BRAND]: "You own a brand. Hand it over or delete it first",
  [LAST_SUPER_ADMIN_BLOCKER]: "You're the only super admin. Make someone else a super admin first",
} as const;
export type DeletionBlocker = keyof typeof DELETION_BLOCKER_MESSAGES;
/** active_party when one of the parties can't be left right now (it starts within the lock, or is live). */
export const ACTIVE_PARTY_STARTS_SOON_MESSAGE = "A party you're in starts soon. Try again once it's over";

/**
 * For active_party, each party in the way and what the person can do about it: leave it (a seat, outside
 * the leave lock), cancel it (theirs to host, still open), or wait (starts_soon: a seat inside the lock,
 * or any party already live, theirs or not).
 */
export const BLOCKING_PARTY_ACTIONS = ["leave", "cancel", "starts_soon"] as const;
export const blockingPartySchema = z.object({
  id: z.string().uuid(), title: z.string(), startsAt: z.string().datetime(), action: z.enum(BLOCKING_PARTY_ACTIONS),
});
export type BlockingParty = z.infer<typeof blockingPartySchema>;
/** A blocker as GET /me/deletion lists it and DELETE /me's 409 carries it in `details`. */
export const deletionBlockerViewSchema = z.object({
  code: z.enum([CASH_BALANCE, WITHDRAWAL_IN_PROGRESS, ACTIVE_PARTY, AMOUNT_OWED, PAYMENT_ISSUE, CONFIG_HOLDER_FLOOR_BLOCKER, OWNS_BRAND, LAST_SUPER_ADMIN_BLOCKER]), message: z.string(),
  /** active_party only. */
  parties: z.array(blockingPartySchema).optional(),
});
export type DeletionBlockerView = z.infer<typeof deletionBlockerViewSchema>;

/** DELETE /me. */
export const deleteAccountSchema = z.object({ reason: z.enum(DELETION_REASONS).optional() });

/** GET /me/deletion: what would stop a delete now, and whether the re-verification is fresh. */
export const deletionStatusSchema = z.object({
  /** Null when not re-verified in the window; else when the window closes. */
  reverifiedUntil: z.string().datetime().nullable(),
  blockers: z.array(deletionBlockerViewSchema),
  reasons: z.array(z.enum(DELETION_REASONS)),
});
export type DeletionStatus = z.infer<typeof deletionStatusSchema>;
export const deleteAccountResponseSchema = z.object({ deleted: z.literal(true) });

/**
 * app_config "accounts". `deletedArchiveRetentionDays`: after this many days a deleted account's archive
 * (email, phone, name, face, bio, About you answers) is cleared, keeping the row, its id and the ledger.
 * Null = never (shipped that way until the privacy policy sets the period).
 */
export const accountsConfigSchema = z.object({ deletedArchiveRetentionDays: z.number().int().min(1).max(3650).nullable() });
export type AccountsConfig = z.infer<typeof accountsConfigSchema>;
export const DEFAULT_ACCOUNTS_CONFIG: AccountsConfig = { deletedArchiveRetentionDays: null };

// ---------------------------------------------------------------- staked parties and guests

/** A party with money in it: an entry fee, or a cash prize to win. Guests can't join these. */
export const isStaked = (p: { entryKobo: number; funding: string; prizeKind: string; hostPoolKobo: number }) =>
  p.entryKobo > 0 || (p.funding === "host" && p.prizeKind === "cash" && p.hostPoolKobo > 0);

// ---------------------------------------------------------------- phone and contacts

/**
 * A Nigerian-first E.164 normaliser: "0803 000 0000", "803…", "234…" and "+234…" all become
 * "+2348030000000". Other countries need their "+" prefix. Returns null for anything that isn't a number.
 */
export function normalisePhone(raw: string): string | null {
  const plus = raw.trim().startsWith("+");
  const digits = raw.replace(/\D/g, "");
  if (plus) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.startsWith("234") && digits.length === 13) return `+${digits}`;
  if (digits.startsWith("0") && digits.length === 11) return `+234${digits.slice(1)}`;
  if (digits.length === 10 && /^[789]/.test(digits)) return `+234${digits}`;
  return null;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** What the app sends for each contact: lowercase hex SHA-256 of the E.164 number. The server never sees the number. */
export async function phoneHash(e164: string): Promise<string> {
  return hex(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(e164)));
}

export const phoneHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** Per request; and per user per Lagos day, CONTACT_SYNCS_PER_DAY requests and CONTACT_HASHES_PER_DAY hashes in all. */
export const CONTACT_HASHES_PER_REQUEST = 1000;
export const CONTACT_SYNCS_PER_DAY = 2;
export const CONTACT_HASHES_PER_DAY = 2000;
export const contactsMatchSchema = z.object({ hashes: z.array(phoneHashSchema).min(1).max(CONTACT_HASHES_PER_REQUEST) });

/** The ID token from verifying the number with Firebase phone auth on a secondary app instance (not linked). */
export const addPhoneSchema = z.object({ idToken: z.string().min(20).max(4096) });
export const addPhoneResponseSchema = z.object({ phoneAdded: z.literal(true) });

/**
 * app_config "phone": whether the optional number is asked for at all (decided 18 Dec 2026: off at launch). Off,
 * the app doesn't offer it, POST /me/phone and contact matching answer 404 `phone_disabled` (so no SMS is ever
 * sent), and a withdrawal doesn't need one. The code stays for when it's switched back on.
 */
export const phoneSettingsSchema = z.object({ enabled: z.boolean() });
export type PhoneSettings = z.infer<typeof phoneSettingsSchema>;
export const DEFAULT_PHONE_SETTINGS: PhoneSettings = { enabled: false };
/** The stored document: the switch and a version, one more on every save (each save is in the admin log with its reason). */
export const phoneConfigSchema = phoneSettingsSchema.extend({ version: z.number().int().min(0) });
export type PhoneConfig = z.infer<typeof phoneConfigSchema>;
export const DEFAULT_PHONE_CONFIG: PhoneConfig = { ...DEFAULT_PHONE_SETTINGS, version: 0 };
/** 404 from the phone and contacts routes while app_config "phone" is off. */
export const PHONE_DISABLED = "phone_disabled";

// ---------------------------------------------------------------- email providers (admin)

export const EMAIL_PROVIDERS = ["zeptomail", "brevo"] as const;
/** The email send log (addresses included) is kept this long, then the worker deletes it. */
export const EMAIL_SEND_RETENTION_DAYS = 30;
export type EmailProviderName = (typeof EMAIL_PROVIDERS)[number];
export const adminEmailSchema = z.object({ primary: z.enum(EMAIL_PROVIDERS) });
/** The other provider: what a failed send falls back to. */
export const backupOf = (primary: EmailProviderName): EmailProviderName => (primary === "zeptomail" ? "brevo" : "zeptomail");

/** GET/PUT /admin/email: which provider sends first, which are configured (keys never leave env), the last sends. */
export const adminEmailViewSchema = z.object({
  primary: z.enum(EMAIL_PROVIDERS),
  backup: z.enum(EMAIL_PROVIDERS),
  /** Null until the first save: the env default (EMAIL_PRIMARY) is in force. */
  version: z.number().int().nullable(),
  updatedAt: z.string().datetime().nullable(),
  providers: z.array(z.object({ name: z.enum(EMAIL_PROVIDERS), configured: z.boolean() })),
  recent: z.array(z.object({ id: z.string(), template: z.string(), to: z.string(), deliveredBy: z.string().nullable(),
    /** Each provider tried, in order: the fallback shows as a failed first attempt. */
    attempts: z.array(z.object({ provider: z.string(), ok: z.boolean(), error: z.string().optional() })),
    at: z.string().datetime() })),
});
export type AdminEmailView = z.infer<typeof adminEmailViewSchema>;

// ---------------------------------------------------------------- public config

/** What GET /config takes from the environment, checked once at start: support contacts, null when not set. */
export const publicEnvConfigSchema = z.object({
  support: z.object({
    email: z.string().email().nullable(),
    /** E.164 ("+2348012345678"); the app opens https://wa.me/<digits>. */
    whatsapp: z.string().regex(/^\+[1-9]\d{7,14}$/, "E.164, like +2348012345678").nullable(),
  }),
});
export type PublicEnvConfig = z.infer<typeof publicEnvConfigSchema>;
/**
 * GET /config: what the app needs before anyone signs in or posts. `social` is the admin's current social
 * config, read per request: the post length cap (check before sending; the server enforces it) and the
 * "your people" window in days (for copy like "played together in the last 30 days"). `signInMethods` is
 * the admin's sign-in switches, also per request, and `phone` whether the number is asked for.
 */
export const publicConfigSchema = publicEnvConfigSchema.extend({
  social: z.object({ cornerPostMaxChars: z.number().int(), yourPeopleDays: z.number().int() }),
  /** Which of Google and Apple to show (Apple only on iOS); the email code is always offered. */
  signInMethods: signInMethodsSchema,
  /** Whether to offer the optional number (Your people, Me) and contact matching; off at launch. */
  phone: phoneSettingsSchema,
  /** The lanes offered for new picks, in order (app_config "lanes"): the builder's lanes, About you's lanes question, Me. */
  lanes: z.array(z.string()),
});
export type PublicConfig = z.infer<typeof publicConfigSchema>;

/** A handle, a person's or a brand's (one namespace: users.handle). */
export const handleSchema = z.string().min(3).max(20).regex(/^[a-z0-9_.]+$/, "lowercase letters, numbers, _ and . only")
  .refine((h) => !h.startsWith(GUEST_HANDLE_PREFIX) && !h.startsWith(DELETED_HANDLE_PREFIX), "that handle is reserved");
