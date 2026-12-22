import { z } from "zod";
import { ADMIN_ROLES } from "./adminRole.js";
import { personSchema } from "./person.js";
import { AGE_STATUSES } from "./ageRule.js";
import { DEFAULT_PARTY_LIMITS, goodsPlaceSchema, MAX_WINNERS, partyLimitsSchema, PRIZE_KINDS, SPLIT_IDS, type SplitId } from "./stakes.js";

export * from "./stakes.js";
export * from "./person.js";
export * from "./climb.js";
export * from "./climbSettings.js";
export * from "./climbWords.js";
export * from "./lanes.js";
export * from "./accounts.js";
export * from "./about.js";
export * from "./admin.js";
export * from "./adminRole.js";
export * from "./chat.js";
export * from "./social.js";
export * from "./corners.js";
export * from "./partyLeave.js";
export * from "./partyEdit.js";
export * from "./rateLimits.js";
export * from "./payments.js";
export * from "./nudges.js";
export * from "./moderation.js";
export * from "./nameFilter.js";
export * from "./partyQuestions.js";
export * from "./templates.js";
export * from "./brandRoles.js";
export * from "./brands.js";
export * from "./images.js";
export * from "./challenges.js";
export * from "./questionKinds.js";
export * from "./ageRule.js";
import { CANCELLED_BY, cancellationSchema } from "./partyLeave.js";
import { hostLobbySchema } from "./partyEdit.js";
import { profileSocialSchema } from "./social.js";
import { BRAND_ROLES } from "./brandRoles.js";
import { CORNER_STATUSES, cornerColorSchema, cornerPostsPageSchema, cornerRefSchema, cornerRegularSchema, cornerViewerCanSchema, cornerViewerSchema, cornerWinnerSchema, hostCornerSchema, yourPeopleFollowingSchema } from "./corners.js";
import { chatMessageSchema, chatPreviewSchema } from "./chat.js";
import { MAX_LANE_OTHER_CHARS, MAX_PARTY_LANES, laneNameSchema } from "./lanes.js";
import { owedSchema } from "./payments.js";
import { DELETED_HANDLE_PREFIX, GUEST_HANDLE_PREFIX, handleSchema } from "./accounts.js";
import { MAX_PARTY_QUESTIONS, MIN_PARTY_QUESTIONS, partyQuestionSchema, templateRefSchema } from "./partyQuestions.js";

/** All money is stored in kobo (integer). ₦200 = 20_000 kobo. */
const KOBO_PER_NAIRA = 100;
export const kobo = (naira: number) => Math.round(naira * 100);
export const naira = (k: number) => "₦" + (k / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 });

/** Bonus coins are counted in kobo like cash (1 coin = 100 kobo) but shown without the ₦. */
const KOBO_PER_COIN = 100;
/** Coins as a number, for inputs and arithmetic (inputs in the console and the app): 50_000 kobo → 500. */
export const coinsFromKobo = (k: number): number => k / KOBO_PER_COIN;
/** Coins as text for display: 50_000 kobo → "500". */
export const coins = (k: number) => coinsFromKobo(k).toLocaleString("en-NG", { maximumFractionDigits: 2 });

/**
 * Party round + settlement config. Admin-editable (stored under key "party" in app_config);
 * this is the default when nothing is stored. Rake, host cut and pot split are config, never hard-coded.
 */
export const partyConfigSchema = z.object({
  /** Fewer joined at start time → cancel and refund. */
  minPlayers: z.number().int().min(2),
  basePoints: z.number().int().positive(),
  maxSpeedBonus: z.number().int().min(0),
  revealSeconds: z.number().int().min(1).max(30),
  revealFloorSeconds: z.number().int().min(0).max(30),
  standingsSeconds: z.number().int().min(1).max(30),
  standingsFloorSeconds: z.number().int().min(0).max(30),
  reconnectGraceSeconds: z.number().int().min(5).max(300),
  /**
   * Slack on top of one full question cycle (question + reveal + standings) before a live party with no
   * round progress counts as stalled; the worker re-kicks it once, then cancels and refunds (stallThresholdSeconds).
   */
  stallGraceSeconds: z.number().int().min(10).max(600),
  /** Platform rake on pooled pots, in basis points. Host-funded pots are never raked. */
  rakeBps: z.number().int().min(0).max(5000),
  /** Host's cut of pooled pots, in basis points. 0 today; a planned product lever. */
  hostCutBps: z.number().int().min(0).max(5000),
  /** What hosts may choose in the Stakes scene: entry, seats, host cash prize, quick picks and splits. */
  limits: partyLimitsSchema,
  /**
   * Coins for hosting (ADR 0020 §7): bonus coins (kobo) to the public host of a party that counts (ADR 0012's
   * real-player rule), paid by the worker after settlement, at most `hostingCoinsPerDay` parties a Lagos day.
   */
  hostingCoinsKobo: z.number().int().min(0).default(0),
  hostingCoinsPerDay: z.number().int().min(0).max(100).default(3),
  /** Start now (POST /parties/:id/start-now): the lobby's countdown before the first question. */
  startNowCountdownSeconds: z.number().int().min(10).max(600).default(60),
  /** The host's fill prompt (nudge and lobby card) this many minutes before the start, when seats aren't full. */
  fillPromptMinutes: z.number().int().min(3).max(60).default(5),
  /** Quick extend (ADR 0021): the most minutes the host's team can add to a party's start, all taps together. */
  extendCapMinutes: z.number().int().min(0).max(120).default(15),
  /** My templates (ADR 0021): how many a host (a person, or a brand) may keep. */
  hostTemplatesMax: z.number().int().min(0).max(200).default(20),
});
export type PartyConfig = z.infer<typeof partyConfigSchema>;

/**
 * GET/PUT /admin/party-config: the party config other than its limits (those are /admin/party-limits): the minimum
 * players, the round's timings, the rake, coins for hosting, start now's countdown and the fill prompt. A PUT sends
 * the keys it changes and a reason; logged with before and after. Also quick extend's cap and how many own templates a host may keep (ADR 0021).
 */
export const adminPartyConfigSchema = partyConfigSchema.omit({ limits: true });
export type AdminPartyConfig = z.infer<typeof adminPartyConfigSchema>;
export const adminPartyConfigBodySchema = z.object({ config: adminPartyConfigSchema.partial(), reason: z.string().trim().min(1).max(500) });

/**
 * How long a live party may go without a question opening before it counts as stalled: one whole cycle
 * (the question's seconds, the reveal and the standings) plus the grace. A healthy room opens a question at
 * least that often. (A 20-second question with the defaults: 20 + 6 + 7 + 30 = 63 seconds.)
 */
export const stallThresholdSeconds = (questionSeconds: number, cfg: Pick<PartyConfig, "revealSeconds" | "standingsSeconds" | "stallGraceSeconds">) =>
  questionSeconds + cfg.revealSeconds + cfg.standingsSeconds + cfg.stallGraceSeconds;
export const DEFAULT_PARTY_CONFIG: PartyConfig = {
  minPlayers: 2,
  basePoints: 100,
  maxSpeedBonus: 100,
  revealSeconds: 6,
  revealFloorSeconds: 3,
  standingsSeconds: 7,
  standingsFloorSeconds: 2,
  reconnectGraceSeconds: 60,
  stallGraceSeconds: 30,
  rakeBps: 1000,
  hostCutBps: 0,
  limits: DEFAULT_PARTY_LIMITS,
  // Coins for hosting start at 0 (row 2b): set in the console.
  hostingCoinsKobo: 0,
  hostingCoinsPerDay: 3,
  startNowCountdownSeconds: 60,
  fillPromptMinutes: 5,
  extendCapMinutes: 15,
  hostTemplatesMax: 20,
};

/**
 * Player flags (ADR 0020 §8). Admin-editable (stored under key "questions" in app_config); this is the default when
 * nothing is stored. A question is voided for everyone in the party once its flaggers reach the share, never on fewer
 * than the floor.
 */
export const questionsConfigSchema = z.object({
  /** A question is voided when flaggers reach this share of the room… */
  flagThresholdPct: z.number().int().min(1).max(100),
  /** …but never on fewer than this many flaggers. */
  flagFloorPlayers: z.number().int().min(1),
});
export type QuestionsConfig = z.infer<typeof questionsConfigSchema>;
export const DEFAULT_QUESTIONS_CONFIG: QuestionsConfig = { flagThresholdPct: 30, flagFloorPlayers: 3 };

export * from "./safety.js";

/** Why a player flagged a question. */
export const FLAG_REASONS = ["wrong_answer", "multiple_correct", "unclear", "out_of_date", "inappropriate"] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];
/** Flags name their question, so a flag that arrives late never lands on the next one. */
export const flagSchema = z.object({ questionId: z.string().uuid(), reason: z.enum(FLAG_REASONS) });

/** Bonus coins a dev-header user (AUTH_MODE=dev) starts with. Real accounts start with none (no sign-up bonus yet, open question 5). */
export const WELCOME_BONUS_KOBO = kobo(500);

import { QUESTION_FORMATS, type QuestionFormat } from "./questionKinds.js";

export const upsertMeSchema = z.object({
  displayName: z.string().min(1).max(40),
  handle: handleSchema,
  // Left out = unchanged (the lanes picked in onboarding survive the Name and face screen).
  avatarEmoji: z.string().min(1).max(8).optional(),
  bio: z.string().max(160).optional(),
  /** Lanes, each offered in the lanes config, at most as many as are offered (checked on the server). */
  interests: z.array(laneNameSchema).max(100).optional(),
});

/** A new party starts this long after it's created unless the host picks a time. */
export const DEFAULT_START_MINUTES = 10;
/** The earliest and latest a host can set a party to start. */
export const MIN_START_LEAD_MINUTES = 1;
export const MAX_START_LEAD_DAYS = 7;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const startWindowHolds = (startsAt: Date, now = Date.now()) =>
  startsAt.getTime() >= now + MIN_START_LEAD_MINUTES * MINUTE_MS && startsAt.getTime() <= now + MAX_START_LEAD_DAYS * DAY_MS;
/** When a party created now starts. */
export const startsAtFor = (input: { startsAt?: string }, now = Date.now()) => (input.startsAt ? new Date(input.startsAt) : new Date(now + DEFAULT_START_MINUTES * MINUTE_MS));

/** "Something else" (lanes.ts): trimmed, single spaces, 1 to MAX_LANE_OTHER_CHARS. */
export const laneOtherSchema = z.string().transform((s) => s.trim().replace(/\s+/g, " ")).pipe(z.string().min(1).max(MAX_LANE_OTHER_CHARS));

export const createPartySchema = z.object({
  title: z.string().min(3).max(60),
  /**
   * The party's lanes, picked by hand in About: 0 to 3 offered lanes (the lanes config; checked on the server), none
   * twice. A public party needs at least one, or `laneOther`; a private party may have neither.
   */
  lanes: z.array(laneNameSchema).max(MAX_PARTY_LANES).default([]),
  /** "Something else": free text when no lane fits, through the name filter. Kept on the party, shown to admins only. */
  laneOther: laneOtherSchema.optional(),
  /**
   * Stakes. The ranges (entry, seats, host prize) and the allowed splits are the admin's party limits, checked by
   * checkStakes() on the server; this schema only holds the shape. Amounts are whole naira, in kobo.
   */
  entryKobo: z.number().int().min(0).multipleOf(KOBO_PER_NAIRA),
  maxPlayers: z.number().int().min(2),
  funding: z.enum(["pooled", "host"]),
  /** The host's cash prize, held from their wallet at creation. */
  hostPoolKobo: z.number().int().min(0).multipleOf(KOBO_PER_NAIRA).default(0),
  /** Product and experience (goods) are a fulfilment record per winning place, never a ledger entry; verified brands only. */
  prizeKind: z.enum(PRIZE_KINDS).default("cash"),
  /** Goods only: the prize for each winning place, best first, one per winner of the split. */
  places: z.array(goodsPlaceSchema).max(MAX_WINNERS).default([]),
  /** How the prize is shared by place: the pooled pot, the host's cash prize, or how many places win goods. */
  split: z.enum(SPLIT_IDS as [SplitId, ...SplitId[]]),
  /** The pace. Omitted with a template: the template's. */
  secondsPerQuestion: z.number().int().min(5).max(60).default(15),
  visibility: z.enum(["public", "private"]).default("public"),
  coverColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#7B5CFF"),
  coverEmoji: z.string().max(8).default("🎉"),
  /** When the first question drops. Omitted → DEFAULT_START_MINUTES from now. */
  startsAt: z.string().datetime({ offset: true }).optional(),
  inviteUserIds: z.array(z.string().uuid()).max(20).default([]),
  /** A crew party: you must be a member; every other member is invited and the party is posted in the crew's chat. */
  crewId: z.string().uuid().optional(),
  /**
   * Made from a template (ADR 0020): the API fills in the pace and cover the host left out from that version of it,
   * and the party keeps a copy of its name and occasion. The questions are always the host's own, below.
   */
  template: templateRefSchema.optional(),
  /** The party's questions, every one written by the host (from scratch or from a template), in play order. */
  questions: z.array(partyQuestionSchema).min(MIN_PARTY_QUESTIONS).max(MAX_PARTY_QUESTIONS),
}).refine((p) => p.funding === "pooled" ? p.prizeKind === "cash" && p.hostPoolKobo === 0 : p.entryKobo === 0, { message: "pooled parties pay cash from the entries; host-funded parties are free to enter" })
  .refine((p) => p.prizeKind === "cash" ? p.places.length === 0 : p.hostPoolKobo === 0, { message: "a cash prize has no goods places, and goods carry no cash prize" })
  .refine((p) => p.startsAt === undefined || startWindowHolds(new Date(p.startsAt)), { message: `a party starts between ${MIN_START_LEAD_MINUTES} minute and ${MAX_START_LEAD_DAYS} days from now`, path: ["startsAt"] });


/** Colyseus room + message names — one source of truth for client and realtime service. */
export const PARTY_ROOM = "party";
export const MSG = {
  // client → server
  /** Send on every change of selection; the last one received before the clock ends is the answer. */
  answer: "answer",
  skip: "skip",
  /** A chat line (chatSendSchema in a party room, inboxSendSchema in the inbox room). Carries a client message id. */
  chat: "chat",
  flag: "flag",
  /** Inbox room: stream a thread's lines while it's open on screen (watchThreadSchema). */
  watch: "watch",
  unwatch: "unwatch",
  // server → client
  phase: "phase",
  question: "question",
  reveal: "reveal",
  standings: "standings",
  finalStandings: "final",
  /** A line in a thread the client is in or watching (chatMessageSchema). */
  chatMessage: "chat:message",
  /** To the sender only: their line was kept, or had been already (chatAckSchema). */
  chatAck: "chat:ack",
  /** A line was held after reports or removed by an admin: drop it from the thread (chatHiddenSchema). */
  chatHidden: "chat:hidden",
  /** Inbox room: a line landed in one of the user's DM or crew threads (inboxUpdateSchema). */
  inbox: "inbox",
  /** Inbox room: an in-app banner, the same content and deep link as the push it replaces (nudgeMessageSchema). */
  nudge: "nudge",
  presence: "presence",
  /** Lobby: the seat count changed (someone joined or left): { partyId, taken, max }. */
  seats: "seats",
  /** A question was voided by player flags: { questionId, idx, total }. No replacement (ADR 0020 §8). */
  questionVoided: "question:voided",
  error: "error",
} as const;

/** Realtime heartbeats this Valkey key while a party's round is running; the worker's watchdog refunds if it goes stale. */
export const partyRoomKey = (partyId: string) => `party:room:${partyId}`;

/** Redis pub/sub channel the worker publishes party lifecycle events on; realtime fans them out. */
/** The base name; publish and subscribe with @contestly/queue's PARTY_EVENTS_CHANNEL, which carries PUBSUB_PREFIX. */
export const PARTY_EVENTS_CHANNEL = "party:events";

/** BullMQ queue names and job payloads. */
export const QUEUES = { notify: "notify", nudgeClock: "nudge_clock", party: "party", climb: "climb", housekeeping: "housekeeping", payments: "payments" } as const;
/**
 * Payments (ADR 0013). `webhook`: process a stored, authenticated provider event. `topup_check` /
 * `payout_submit` / `payout_check`: one top-up or withdrawal, through the same locked transitions as every
 * other path. `sweep` (every minute) finds whatever is due, so a lost job only delays. `invariants`
 * (hourly) and `reconcile` (nightly, per provider) never fix anything: they alert, and a breach pauses payouts.
 */
/**
 * Three wrong options for a host-written question (ADR 0015): a generation call, then the safety checks. The API
 * waits for the result, so it has its own queue and workers in the questions service: a host in the builder never
 * waits behind a set generation.
 */

export type PaymentsJob =
  | { kind: "webhook"; eventId: string }
  | { kind: "topup_check"; topupId: string }
  | { kind: "payout_submit" | "payout_check"; payoutId: string }
  | { kind: "sweep" } | { kind: "invariants" }
  | { kind: "reconcile"; provider?: string; day?: string };
/**
 * The Climb's scheduled jobs, both repeatable on the Lagos clock. `day_start`: pin this week's prize
 * version and snapshot its Everyone board for ▲/▼ since yesterday. `week_close`: rank every finished week that hasn't been
 * closed and write its pending weekly awards.
 */
/** day_start, week_close: the Climb's clock. challenge_expire: a challenge's invites still pending at its expiry are recorded expired (ADR 0020 decision 13). */
export type ClimbJob = { kind: "day_start" } | { kind: "week_close" } | { kind: "challenge_expire"; challengeId: string };
/** A public party opened: its host's corner followers with alerts on hear about it (the corner_party nudge). */
export type NotifyFollowersJob = { kind: "party_created"; partyId: string; hostId: string };
export type NotifyInviteJob = { kind: "party_invite"; partyId: string; fromUserId: string; toUserIds: string[] };
/** People were @-mentioned in a chat line (only real members of the thread; never the author): the mention nudge, batched per thread. */
export type NotifyMentionJob = { kind: "chat_mention"; threadId: string; messageId: string; fromUserId: string; toUserIds: string[] };
/**
 * A person's new line in a DM or a crew: the message nudge (dm_message; crew_message for members with the crew's
 * alerts on). Whoever it mentions gets the mention instead.
 */
export type NotifyChatLineJob = { kind: "chat_line"; messageId: string; mentionedUserIds: string[] };
/** An admin's test push to one person's devices; the job's result is the answer (PushTestResult). */
export type NotifyPushTestJob = { kind: "push_test"; userId: string };
/** Someone (signed up) joined a party: the host and seated players they're one of the people of hear it (row 9). */
export type NotifyPartyJoinedJob = { kind: "party_joined"; partyId: string; userId: string };
/** A (not muted) reply to a corner post: the host hears it, and anyone @mentioned in it. */
export type NotifyCornerReplyJob = { kind: "corner_reply"; postId: string; replyId: string; fromUserId: string };
/**
 * The nudge engine's clock (row 9), repeatable, on its own queue (`nudge_clock`) so event jobs never wait ahead of it:
 * `deliver_nudges` every few seconds sends what's due;
 * `nudge_minute` records the time-based party nudges (starts in 5 / in a minute, is live, filling up);
 * `nudge_hourly` streaks at risk, guest follow-ups and win-backs, each at its local hour.
 */
export type NudgeClockJob = { kind: "deliver_nudges" } | { kind: "nudge_minute" } | { kind: "nudge_hourly" };
export type NotifyJob = NotifyFollowersJob | NotifyInviteJob | NotifyMentionJob | NotifyChatLineJob | NotifyPushTestJob | NotifyPartyJoinedJob | NotifyCornerReplyJob;
/** Chat jobs in the worker: transcribe a voice note into the moderation queue. */
/**
 * `cancel_generation_failed`: a party that is already live has no playable set (its start-time
 * re-check couldn't be completed); the worker refunds (it owns that cancel). Before
 * start, a failed generation never cancels: the host is notified and can retry.
 */
export type PartyJob =
  | { kind: "start" | "cancel_if_empty" | "settle" | "watchdog"; partyId: string }
  /** After a settle commits: who played whom and the host's corner progress (ADR 0012). Never part of settlement. */
  | { kind: "record_progress"; partyId: string }
  /** An admin cancelled the party: refund and cancel through the same path as every other cancel. */
  | { kind: "admin_cancel"; partyId: string; reason: string }
  /**
   * A ban or suspension committed (ADR 0014): cancel and refund the person's hosted open parties, free and refund
   * their seats in others' open parties, hold their requested withdrawals. Idempotent.
   */
  | { kind: "ban_effects"; userId: string }
  /** Every minute: starts or cancels any open party past its startsAt whose start job was lost. */
  | { kind: "sweep" };
/**
 * Daily clean-up in the worker: `purge_email_sends` deletes the email send log past its retention;
 * `purge_voice_notes` deletes uploads nobody sent and voice notes past their retention from storage;
 * `purge_deleted_archives` clears deleted accounts' archived personal fields past the accounts retention
 * (does nothing while that's unset; ADR 0010). `deliver_alerts`, every few seconds: send admin alerts that are
 * due (apps/worker/src/alertDelivery.ts).
 */
export type HousekeepingJob = { kind: "purge_email_sends" } | { kind: "purge_voice_notes" } | { kind: "purge_deleted_archives" } | { kind: "deliver_alerts" }
  /** Every minute: lift suspensions and chat timeouts that have run out (ADR 0014). */
  | { kind: "lift_expired" };
/** Response shapes. The UI's api-client parses every response with these. */
export const healthResponseSchema = z.object({ ok: z.boolean(), service: z.string(), time: z.string() });

/** The processes that write a heartbeat to Valkey; GET /health/deep reports each. */
export const HEALTH_PROCESSES = ["api", "worker", "realtime"] as const;
export type HealthProcess = (typeof HEALTH_PROCESSES)[number];
/** A heartbeat older than this means the process is down (or every instance of it is). */
export const HEARTBEAT_FRESH_SECONDS = 60;
const healthCheckSchema = z.object({ ok: z.boolean(), latencyMs: z.number().int().nullable() });
/**
 * GET /health/deep (no auth): what an external uptime monitor hits every minute. 503 unless everything is ok. Says
 * only up or down and how long ago: no hosts, versions, counts or errors.
 */
export const deepHealthSchema = z.object({
  ok: z.boolean(),
  checkedAt: z.string().datetime(),
  postgres: healthCheckSchema,
  valkey: healthCheckSchema,
  processes: z.record(z.enum(HEALTH_PROCESSES), z.object({ ok: z.boolean(), lastBeatAt: z.string().datetime().nullable(), ageSeconds: z.number().int().nullable() })),
});
export type DeepHealth = z.infer<typeof deepHealthSchema>;
export const walletSchema = z.object({ cashKobo: z.number().int(), bonusKobo: z.number().int() });
export const publicUserSchema = z.object({
  id: z.string().uuid(),
  handle: z.string(),
  displayName: z.string(),
  avatarEmoji: z.string(),
  bio: z.string().nullable(),
  interests: z.array(z.string()),
  isBrand: z.boolean(),
  isVerified: z.boolean(),
  streakDays: z.number().int(),
});
export const meResponseSchema = publicUserSchema.extend({ wallet: walletSchema });
/** GET /me: the session's own account, guests included (their wallet is empty: coins arrive at sign-up). */
export const sessionMeResponseSchema = meResponseSchema.extend({
  isGuest: z.boolean(),
  /** Either admin role (kept for the app; adminRole says which). */
  isAdmin: z.boolean(),
  adminRole: z.enum(ADMIN_ROLES).nullable(),
  email: z.string().nullable(),
  /** A verified number is on the account (it's never shown). */
  phoneAdded: z.boolean(),
  canWithdraw: z.boolean(),
  /** An active chat timeout's end (ISO), so composers can say so before a send is refused; null when there's none. */
  chatTimeoutUntil: z.string().datetime().nullable().default(null),
  /** Whether cash is open to them (ADR 0018 §9): lists mark prize parties for under-18s. Never the answers themselves. */
  ageStatus: z.enum(AGE_STATUSES).default("unknown"),
});
export type SessionMe = z.infer<typeof sessionMeResponseSchema>;
/** POST /me/guest: the guest's name for a free party. */
export const guestResponseSchema = publicUserSchema.extend({ isGuest: z.literal(true) });


/** POST /me/contacts/match: people among the viewer's contacts who added a number. They become your people (ADR 0012). */
export const contactsMatchResponseSchema = z.object({ matches: z.array(personSchema) });
/**
 * GET /me/contacts: your matched contacts who are on Contestly, either way (you have their number or they have
 * yours), whether or not they've ever played; for crew invites and "your people". By name.
 */
export const myContactsSchema = z.object({ contacts: z.array(personSchema) });
export type MyContacts = z.infer<typeof myContactsSchema>;

/** GET /me/played-with: people from finished parties I played, most parties together first, then most recent. */
export const playedWithEntrySchema = personSchema.extend({ partiesTogether: z.number().int(), lastPlayedAt: z.string().datetime() });
export const playedWithResponseSchema = z.array(playedWithEntrySchema);

/** GET /users/:handle: a profile with play stats, their corner (if they have one) and open parties hosted. People aren't followed (ADR 0012). */
export const userStatsSchema = z.object({
  parties: z.number().int(),
  wins: z.number().int(),
  /** Best finishing rank in any finished party; null until one has been played. No prize amounts: profiles lead with play. */
  bestRank: z.number().int().nullable(),
});

/** GET /wallet: balances plus the latest ledger entries, newest first. */
export const ledgerEntrySchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["cash", "bonus"]),
  amountKobo: z.number().int(),
  /** party_entry, party_prize, party_refund, party_fund, topup, welcome_bonus, … */
  type: z.string(),
  refType: z.string().nullable(),
  refId: z.string().nullable(),
  createdAt: z.string().datetime(),
});
/** owed: what the person owes after a duplicate payout (repaid first from any new cash; withdrawals wait), or null. */
export const walletResponseSchema = walletSchema.extend({ history: z.array(ledgerEntrySchema), owed: owedSchema.nullable() });

/** A party's public host, resolved only through publicHost() (ADR 0001). Step 4 adds kind "brand". */
export const publicHostSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(["user", "brand"]),
  handle: z.string(),
  displayName: z.string(),
  avatarEmoji: z.string(),
  isBrand: z.boolean(),
  isVerified: z.boolean(),
});

export const PARTY_STATUSES = ["open", "live", "finished", "cancelled"] as const;
export type PartyStatus = (typeof PARTY_STATUSES)[number];

/** The parties row as the API returns it. */
export const partyRowSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  /** Its lanes, as the host picked them (a retired lane stays). Never `laneOther`, which only admins see. */
  lanes: z.array(z.string()),
  entryKobo: z.number().int(),
  maxPlayers: z.number().int(),
  questionCount: z.number().int(),
  questionSeconds: z.number().int(),
  funding: z.enum(["pooled", "host"]),
  hostPoolKobo: z.number().int(),
  prizeKind: z.enum(PRIZE_KINDS),
  split: z.array(z.number().int()),
  /** The split's id; null for a party made before splits were a fixed list. */
  splitId: z.enum(SPLIT_IDS as [SplitId, ...SplitId[]]).nullable(),
  visibility: z.enum(["public", "private"]),
  coverColor: z.string(),
  coverEmoji: z.string(),
  status: z.enum(PARTY_STATUSES),
  startsAt: z.string().datetime(),
  /** Why it was cancelled (cancellationOf); null unless it was. */
  cancellation: cancellationSchema.nullable(),
});

/** Faces on a party card. */
export const MAX_PARTY_FACES = 4;
/** The viewer's people (crew, contacts, played with lately), named on a card ("Ada and 2 of your people are in"). */
export const MAX_FRIENDS_NAMED = 2;

/**
 * Who's in a party, as a card shows it: the first faces (the host's, if they play, then by join time),
 * and the viewer's people who are in it, the first few named, with how many in all.
 */
export const partyPeopleSchema = z.object({
  faces: z.array(personSchema),
  friendsIn: z.object({ people: z.array(personSchema), count: z.number().int() }),
});

/**
 * What one winning place gets, worked out by the server. Cash (pooled or the host's): `amountKobo`, for a pooled pot
 * its share right now after the rake, growing with every seat. Goods: `text` and, if the host gave one, `valueKobo`.
 */
export const placePrizeSchema = z.object({
  place: z.number().int().positive(),
  amountKobo: z.number().int().nullable(),
  text: z.string().nullable(),
  valueKobo: z.number().int().nullable(),
});
export type PlacePrize = z.infer<typeof placePrizeSchema>;

/** GET /parties: one card in Discover. `potKobo` is the pooled pot before the rake, or the host's cash prize. */
export const partySummarySchema = partyRowSchema.extend({
  host: publicHostSchema,
  playerCount: z.number().int(),
  potKobo: z.number().int(),
  places: z.array(placePrizeSchema),
}).merge(partyPeopleSchema);
export const partiesResponseSchema = z.array(partySummarySchema);

/** Always disclosed in the lobby and the game (ADR 0020 §11). Never any content. */
export const questionDisclosureSchema = z.object({
  /** "Host-written" in the lobby and on the game screen (ADR 0020 §11): the host wrote every question and hosts, never plays. */
  hostWritten: z.literal(true),
  /** How many questions the party plays. */
  count: z.number().int(),
});

/** The disclosure for a party row. One builder for the API and the room. Never content. */
export const questionDisclosure = (p: { questionCount: number }): z.infer<typeof questionDisclosureSchema> => ({ hostWritten: true, count: p.questionCount });

export const partyPlayerSchema = z.object({
  id: z.string().uuid(),
  handle: z.string(),
  displayName: z.string(),
  avatarEmoji: z.string(),
  score: z.number().int().nullable(),
  rank: z.number().int().nullable(),
  prizeKobo: z.number().int().nullable(),
});

/** "@ada.o" in chat: a handle token, never ending in "." so "@kemz." is kemz at the end of a sentence. */
const MENTION_TOKEN = /(@[A-Za-z0-9_.]*[A-Za-z0-9_])/;
/** A chat line split around its @handle tokens: the odd indices are the tokens, "@" included. */
export const splitMentions = (text: string) => text.split(MENTION_TOKEN);
/** The handles a chat line mentions, lowercased and once each. The server keeps only those that are real users. */
export const mentionedHandles = (text: string) => [...new Set(splitMentions(text).filter((_, i) => i % 2).map((t) => t.slice(1).toLowerCase()))];


/** The app's URL scheme (app.json "scheme"): contestly://party/<id> opens party detail. */
export const APP_LINK_SCHEME = "contestly";
/** A party's links to share: the app's own scheme, and a web link that opens the app or the store. */
export const partyLinksSchema = z.object({ app: z.string(), web: z.string().url() });

/** GET /parties/:id: the lobby before the room is joined. `joined` is the viewer's seat. */
export const partyDetailSchema = partySummarySchema.extend({
  invite: partyLinksSchema,
  /** Who invited the viewer, while the invite is pending. */
  invitedBy: personSchema.nullable(),
  /** The host's corner, if they have one: the lobby's "Follow corner". */
  hostCorner: hostCornerSchema.nullable(),
  questions: questionDisclosureSchema,
  players: z.array(partyPlayerSchema),
  joined: z.boolean(),
  /** The party's chat thread: its latest lines here, older ones from GET /chats/:threadId/messages. */
  threadId: z.string().uuid(),
  chat: z.array(chatMessageSchema),
  /** The host's lobby tools (start now, the fill card), for the host's team while it's open; null for everyone else. */
  hostLobby: hostLobbySchema.nullable(),
  /** The server's clock when it answered: the app counts down from server time (serverOffsetMs), so every phone shows the same number. */
  serverNow: z.string().datetime(),
});

/** POST /parties/:id/join. A replayed join (already seated) charges nothing and carries no `paid`. */
export const joinPartyResponseSchema = z.object({
  joined: z.literal(true),
  replayed: z.boolean().optional(),
  paid: z.object({ fromBonus: z.number().int(), fromCash: z.number().int() }).optional(),
  potKobo: z.number().int().optional(),
});

/** In finished parties both played: how often each placed above the other. Ties count for neither. */
export const headToHeadSchema = z.object({ me: z.number().int(), them: z.number().int(), played: z.number().int() });

/** One of someone's finished parties on their profile, with where they placed. */
export const recentPartySchema = partyRowSchema.pick({ id: true, title: true, lanes: true, coverColor: true, coverEmoji: true, startsAt: true }).extend({
  rank: z.number().int().nullable(),
  playerCount: z.number().int(),
});
/** Finished parties on a profile. Only public ones, and private ones the viewer was also in. */
export const MAX_PROFILE_RECENT_PARTIES = 5;

export const userProfileSchema = publicUserSchema.merge(profileSocialSchema).extend({
  stats: userStatsSchema,
  /** Their corner, if they have one unlocked: "Follow corner" goes there. */
  corner: hostCornerSchema.nullable(),
  /** Null signed out and on your own profile. */
  headToHead: headToHeadSchema.nullable(),
  recent: z.array(recentPartySchema),
  hosting: z.array(partyRowSchema),
});

/**
 * GET /corners/:id: a host's corner (ADR 0012). Up next (their open and live public parties), recent
 * winners, this week's Regulars by party points in their parties, followers, and posts. `viewer.isOwner`
 * shows the host's tools; `muted` is never sent, so a muted follower isn't told.
 */
export const cornerPageSchema = z.object({
  corner: cornerRefSchema.extend({ bio: z.string().nullable(), status: z.enum(CORNER_STATUSES), unlockedAt: z.string().datetime().nullable() }),
  /**
   * isOwner: the viewer is the corner's account (themselves, or the brand they act as with x-act-as). brandRole: their
   * role on the brand that owns it, acting or not (null otherwise). can: what to show them (cornerViewerCanSchema).
   */
  viewer: cornerViewerSchema.extend({ isOwner: z.boolean(), brandRole: z.enum(BRAND_ROLES).nullable(), can: cornerViewerCanSchema }),
  yourPeopleFollowing: yourPeopleFollowingSchema,
  upNext: z.array(partySummarySchema),
  winners: z.array(cornerWinnerSchema),
  regulars: z.object({ week: z.string(), rows: z.array(cornerRegularSchema) }),
  posts: cornerPostsPageSchema,
});
export type CornerPage = z.infer<typeof cornerPageSchema>;

/** Each party in GET /me/parties: why it's mine, its last chat line, who invited me, and where I placed. */
export const MY_PARTY_ROLES = ["hosting", "playing", "invited"] as const;
export const myPartySchema = partySummarySchema.extend({
  role: z.enum(MY_PARTY_ROLES),
  /** To invite people from Home without opening the party. */
  invite: partyLinksSchema,
  /** The party's chat thread (Chats › Parties), its last line, and what the viewer hasn't read. */
  threadId: z.string().uuid().nullable(),
  lastLine: chatPreviewSchema.nullable(),
  unread: z.number().int(),
  invitedBy: personSchema.nullable(),
  myRank: z.number().int().nullable(),
});
/**
 * GET /me/parties. invited: pending invites to open parties, soonest first. live, then upcoming
 * (soonest first), then recent: finished or cancelled in the last MY_RECENT_DAYS, newest first.
 */
export const MY_RECENT_DAYS = 14;
export const MY_RECENT_LIMIT = 20;
export const myPartiesResponseSchema = z.object({
  invited: z.array(myPartySchema),
  live: z.array(myPartySchema),
  upcoming: z.array(myPartySchema),
  recent: z.array(myPartySchema),
  /** The server's clock when it answered: Home's party card counts down in server time. */
  serverNow: z.string().datetime(),
});

/** Invites per party, from everyone in it together. */
export const MAX_INVITES_PER_PARTY = 50;
/** POST /parties/:id/invites: only people the inviter has as contacts, has played with, or shares a crew with. */
export const inviteToPartySchema = z.object({ userIds: z.array(z.string().uuid()).min(1).max(MAX_INVITES_PER_PARTY) });
/** → 201: how many were newly invited (already invited, already in, or yourself are skipped). */
export const inviteToPartyResponseSchema = z.object({ invited: z.number().int() });
/** POST /parties/:id/invite/dismiss → the viewer's invite to this party, dismissed. */
export const dismissInviteResponseSchema = z.object({ status: z.literal("dismissed") });

/**
 * Parties on a corner (ADR 0012): a corner owner's public party goes up on their corner's Up next and pings
 * the corner's followers who have its alerts on; a private (invite-only) party does neither. The one rule.
 */
export const postsToCorner = (visibility: "public" | "private") => visibility === "public";
/** The host's shown corner, for the builder's "Goes up on your corner. Your N followers get a ping". */
export const cornerReachSchema = z.object({
  cornerId: z.string().uuid(),
  name: z.string(),
  color: cornerColorSchema,
  /** Everyone following the corner. */
  followerCount: z.number().int(),
  /** The followers a public party pings: their alerts for this corner are on. */
  pingCount: z.number().int(),
});
export type CornerReach = z.infer<typeof cornerReachSchema>;

/** POST /parties → 201: the new party, its question set's state, and the host's own seat (sealed) counted. */
export const createPartyResponseSchema = partyRowSchema.extend({
  questions: questionDisclosureSchema,
  playerCount: z.number().int(),
  potKobo: z.number().int(),
  places: z.array(placePrizeSchema),
  /** Whether this party went up on the host's corner and pinged its followers (public, and the host has a shown corner). */
  postsToCorner: z.boolean(),
  /** The host's corner, if shown; null without one. */
  corner: cornerReachSchema.nullable(),
});

/** GET /parties/limits: what the signed-in host may choose now, the rake the pot preview takes, and whether they may offer goods. */
export const partyLimitsResponseSchema = z.object({
  /** With the platform fee (feeBps, feeMinKobo, feeMaxKobo): the Stakes scene shows it with platformFeeKobo() before publishing. */
  limits: partyLimitsSchema,
  /** The most this host may put up as a cash prize: the limits' highest, or their host type's cap if lower (checkPrizeCaps). */
  hostPrizeCapKobo: z.number().int(),
  rakeBps: z.number().int(),
  hostCutBps: z.number().int(),
  canOfferGoods: z.boolean(),
  /** Acting as a brand that isn't verified yet: only free parties (entry 0, no prize; brand_not_verified otherwise). */
  freeOnly: z.boolean(),
  /** The host's shown corner, for the Doors scene: a public party goes up on it (postsToCorner). Null without one. */
  corner: cornerReachSchema.nullable(),
  /**
   * Acting as Contestly (the platform brand; 19 Dec 2026): its cash prize is platform money, with no fee, inside the
   * per-party limit and what's left of this Lagos month's budget (hostPrizeCapKobo already the lowest of them). Null otherwise.
   */
  official: z.object({ maxPrizePerPartyKobo: z.number().int(), leftKobo: z.number().int() }).nullable().default(null),
});
export type PartyLimitsResponse = z.infer<typeof partyLimitsResponseSchema>;
/** GET and PUT /admin/party-limits: the limits as stored, quick picks outside their range included. */
export const adminPartyLimitsSchema = z.object({ limits: partyLimitsSchema });


/** The `error` code in a refused request's body, e.g. insufficient_funds (402), party_full (409). */
export const apiErrorBodySchema = z.object({ error: z.string() });

export type HealthResponse = z.infer<typeof healthResponseSchema>;
export type Wallet = z.infer<typeof walletSchema>;
export type PublicUser = z.infer<typeof publicUserSchema>;
export type MeResponse = z.infer<typeof meResponseSchema>;
export type LedgerEntry = z.infer<typeof ledgerEntrySchema>;
export type WalletResponse = z.infer<typeof walletResponseSchema>;
export type PublicHost = z.infer<typeof publicHostSchema>;
export type PartySummary = z.infer<typeof partySummarySchema>;
export type PartyDetail = z.infer<typeof partyDetailSchema>;
export type PartyPlayer = z.infer<typeof partyPlayerSchema>;
export type QuestionDisclosure = z.infer<typeof questionDisclosureSchema>;
export type JoinPartyResponse = z.infer<typeof joinPartyResponseSchema>;
export type UserProfile = z.infer<typeof userProfileSchema>;
export type PlayedWithEntry = z.infer<typeof playedWithEntrySchema>;
export type PartyPeople = z.infer<typeof partyPeopleSchema>;
export type PartyLinks = z.infer<typeof partyLinksSchema>;
export type HeadToHead = z.infer<typeof headToHeadSchema>;
export type RecentParty = z.infer<typeof recentPartySchema>;
export type MyPartyRole = (typeof MY_PARTY_ROLES)[number];
export type MyParty = z.infer<typeof myPartySchema>;
export type MyPartiesResponse = z.infer<typeof myPartiesResponseSchema>;
export type InviteToPartyInput = z.infer<typeof inviteToPartySchema>;
export type CreatePartyInput = z.infer<typeof createPartySchema>;
export type UpsertMeInput = z.infer<typeof upsertMeSchema>;
export type CreatePartyResponse = z.infer<typeof createPartyResponseSchema>;

/**
 * The party room protocol: every message the room sends, as the app parses it. The room builds these
 * from packages/game (publicView, Reveal, StandingRow); the app never trusts an unparsed message.
 */
const roomOptions = z.array(z.string()).min(2).max(6);
/** What each format shows while its question is open: the engine's publicView, answers stripped. */
export const questionViewSchemas = {
  pick_one: z.object({ question: z.string(), options: roomOptions }),
  pick_all: z.object({ question: z.string(), options: roomOptions }),
  order: z.object({ question: z.string(), items: z.array(z.string()).min(2).max(6) }),
  match: z.object({ question: z.string(), left: z.array(z.string()).min(2).max(6), right: z.array(z.string()).min(2).max(6) }),
  picture: z.object({ question: z.string(), imageUrl: z.string(), imageAlt: z.string(), options: roomOptions }),
} as const satisfies Record<QuestionFormat, z.ZodTypeAny>;

/** A player's answer, per format. One source for the engine's graders and the app's answer UIs. */
export const answerSchemas = {
  pick_one: z.object({ index: z.number().int().min(0).max(5) }),
  pick_all: z.object({ indexes: z.array(z.number().int().min(0).max(5)).max(6) }),
  order: z.object({ order: z.array(z.number().int().min(0).max(5)).max(6) }),
  match: z.object({ pairs: z.array(z.number().int().min(0).max(5)).max(6) }),
  picture: z.object({ index: z.number().int().min(0).max(5) }),
} as const satisfies Record<QuestionFormat, z.ZodTypeAny>;
export type AnswerFor<F extends QuestionFormat> = z.infer<(typeof answerSchemas)[F]>;

const payloadOptions = z.array(z.string().min(1)).min(2).max(6);
const payloadIndexes = z.array(z.number().int().min(0)).min(1);
/** `xs` uses each of 0..n-1 exactly once. */
const isPermutation = (xs: number[], n: number) => xs.length === n && new Set(xs).size === n && xs.every((i) => i < n);

/**
 * A question's full payload, answers included: what the engine stores and grades against, and what a
 * curate host's team reviews. Answer keys must point inside the question, so neither a generator slip
 * nor a host edit can make a question unanswerable. Never sent to a player before the question closes.
 */
export const questionPayloadSchemas = {
  pick_one: z.object({
    question: z.string().min(1),
    options: payloadOptions,
    correctIndex: z.number().int().min(0),
  }).refine((p) => p.correctIndex < p.options.length, "correctIndex must point at an option"),
  pick_all: z.object({
    question: z.string().min(1),
    options: payloadOptions,
    correctIndexes: payloadIndexes,
  }).refine((p) => new Set(p.correctIndexes).size === p.correctIndexes.length && p.correctIndexes.every((i) => i < p.options.length), "correctIndexes must be distinct options"),
  /** `items` is the display order (pre-shuffled by the author/generator); `correctOrder` lists item indexes in the right sequence. */
  order: z.object({
    question: z.string().min(1),
    items: z.array(z.string().min(1)).min(3).max(6),
    correctOrder: payloadIndexes,
  }).refine((p) => isPermutation(p.correctOrder, p.items.length), "correctOrder must use every item exactly once"),
  /** `right` is pre-shuffled; `pairs[i]` is the index into `right` that matches `left[i]`. */
  match: z.object({
    question: z.string().min(1),
    left: z.array(z.string().min(1)).min(2).max(6),
    right: z.array(z.string().min(1)).min(2).max(6),
    pairs: payloadIndexes,
  }).refine((p) => p.left.length === p.right.length && isPermutation(p.pairs, p.right.length), "pairs must match every left item to a distinct right item"),
  /** An image with a caption, then pick one. Images come from a licensed/generated pool with alt text. */
  picture: z.object({
    question: z.string().min(1),
    imageUrl: z.string().min(1),
    imageAlt: z.string().min(1),
    options: payloadOptions,
    correctIndex: z.number().int().min(0),
  }).refine((p) => p.correctIndex < p.options.length, "correctIndex must point at an option"),
} as const satisfies Record<QuestionFormat, z.ZodTypeAny>;
export type QuestionPayload<F extends QuestionFormat = QuestionFormat> = z.infer<(typeof questionPayloadSchemas)[F]>;

const openQuestion = {
  /** Echoed when flagging, so a late flag never lands on the next question. */
  questionId: z.string().uuid(),
  idx: z.number().int().min(0),
  total: z.number().int().min(1),
  seconds: z.number().int().positive(),
  /** Server epoch ms. The countdown is display only; the server closes the question. */
  openedAt: z.number(),
  closesAt: z.number(),
};
export const roomQuestionSchema = z.discriminatedUnion("format", [
  z.object({ ...openQuestion, format: z.literal("pick_one"), view: questionViewSchemas.pick_one }),
  z.object({ ...openQuestion, format: z.literal("pick_all"), view: questionViewSchemas.pick_all }),
  z.object({ ...openQuestion, format: z.literal("order"), view: questionViewSchemas.order }),
  z.object({ ...openQuestion, format: z.literal("match"), view: questionViewSchemas.match }),
  z.object({ ...openQuestion, format: z.literal("picture"), view: questionViewSchemas.picture }),
]);

/** The right answer, sent only once the question has closed. Its shape follows the question's format. */
export const revealAnswerSchema = z.union([
  z.object({ correctIndex: z.number().int() }),
  z.object({ correctIndexes: z.array(z.number().int()) }),
  z.object({ correctOrder: z.array(z.number().int()) }),
  z.object({ pairs: z.array(z.number().int()) }),
]);
export const roomVerdictSchema = z.object({
  userId: z.string().uuid(),
  /** 0..1; partial credit for pick-all, order and match. */
  correctness: z.number().min(0).max(1),
  points: z.number().int(),
  /** null: no answer. */
  answeredMs: z.number().int().nullable(),
  /** What the player submitted ("Your pick"); null when they didn't answer. */
  answer: z.unknown().nullable(),
});
export const roomRevealSchema = z.object({
  idx: z.number().int(),
  questionId: z.string().uuid(),
  voided: z.boolean(),
  answer: revealAnswerSchema,
  explanation: z.string().optional(),
  /** Per-option counts for option formats; null for order and match, and for a voided question. */
  distribution: z.array(z.number().int()).nullable(),
  answered: z.number().int(),
  noAnswer: z.number().int(),
  verdicts: z.array(roomVerdictSchema),
  endsAt: z.number(),
  skippableAt: z.number(),
});

export const standingRowSchema = z.object({
  userId: z.string().uuid(),
  score: z.number().int(),
  timeMs: z.number().int(),
  rank: z.number().int().min(1),
  /** From the server's previous standings; null on the first. The client never infers it. */
  prevRank: z.number().int().min(1).nullable(),
});
export const roomStandingsSchema = z.object({
  rows: z.array(standingRowSchema),
  endsAt: z.number(),
  skippableAt: z.number(),
  chatOpen: z.boolean(),
  lastQuestion: z.boolean(),
});
export const roomFinalSchema = z.object({ rows: z.array(standingRowSchema) });

export const ROOM_PHASES = ["lobby", "question", "reveal", "standings", "finished", "cancelled"] as const;
export type RoomPhase = (typeof ROOM_PHASES)[number];
/** Sent on join (with the party's status and disclosure) and on lifecycle changes (phase only). */
export const roomPhaseSchema = z.object({
  phase: z.enum(ROOM_PHASES),
  partyStatus: z.enum(PARTY_STATUSES).optional(),
  questions: questionDisclosureSchema.optional(),
  /** On "cancelled" by the host: who, and the line to show (hostCancelMessage); the room then closes with HOST_CANCELLED_CLOSE_CODE. */
  by: z.enum(CANCELLED_BY).optional(),
  message: z.string().optional(),
  /** On join: the start and the server's clock, so the lobby counts down in server time. */
  startsAt: z.string().datetime().optional(),
  serverNow: z.string().datetime().optional(),
});
/**
 * MSG.seats: the lobby's seat count, sent whenever someone joins or leaves or the host edits; with the start, so a moved
 * start resets the countdown, and the server's clock, so every phone counts to the same second.
 */
export const roomSeatsSchema = z.object({
  partyId: z.string().uuid(), taken: z.number().int().nonnegative(), max: z.number().int().positive(),
  startsAt: z.string().datetime().optional(), serverNow: z.string().datetime().optional(),
});

/** Someone actually connected to the room right now. `plays` is false for a curate host, who watches. */
export const roomMemberSchema = z.object({ id: z.string().uuid(), handle: z.string(), displayName: z.string(), avatarEmoji: z.string(), plays: z.boolean() });
export const roomPresenceSchema = z.object({ partyId: z.string().uuid(), online: z.array(roomMemberSchema) });
/** The room's msgpack encoding turns the row's timestamp into a Date; normalise it to the ISO string HTTP sends. */
export const roomVoidedSchema = z.object({ questionId: z.string().uuid(), idx: z.number().int(), total: z.number().int() });
/** not_open, too_late, chat_closed, flag_closed, validation, rate_limited, chat_timeout, cannot_message, request_pending, … */
export const roomErrorSchema = z.object({
  error: z.string(),
  /** A refused chat line: which one, so the composer can mark it. */
  clientMsgId: z.string().uuid().optional(),
  /** rate_limited: seconds until sending works again. */
  retryAfter: z.number().int().optional(),
  /** chat_timeout: when the sender's chat timeout ends (ISO), as the HTTP refusal's details.until. */
  until: z.string().datetime().optional(),
});

export type QuestionView<F extends QuestionFormat = QuestionFormat> = z.infer<(typeof questionViewSchemas)[F]>;
export type RoomQuestion = z.infer<typeof roomQuestionSchema>;
export type RevealAnswer = z.infer<typeof revealAnswerSchema>;
export type RoomVerdict = z.infer<typeof roomVerdictSchema>;
export type RoomReveal = z.infer<typeof roomRevealSchema>;
export type StandingRowView = z.infer<typeof standingRowSchema>;
export type RoomStandings = z.infer<typeof roomStandingsSchema>;
export type RoomFinal = z.infer<typeof roomFinalSchema>;
export type RoomPhaseMessage = z.infer<typeof roomPhaseSchema>;
export type RoomMember = z.infer<typeof roomMemberSchema>;
export type RoomPresence = z.infer<typeof roomPresenceSchema>;
export type RoomVoided = z.infer<typeof roomVoidedSchema>;
export type RoomError = z.infer<typeof roomErrorSchema>;

export * from "./chatRate.js";
