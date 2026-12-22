/**
 * Nudges (row 9): every push and in-app banner the worker sends. Each kind is one entry in NUDGE_KINDS: its
 * category (the toggle that silences it), whether it's a live-party event (outside the daily push cap; inside
 * quiet hours), its own cap, how it batches, and its copy. The engine (packages/db/src/nudges) applies the rules
 * the same way to every kind; adding a kind is an entry here and an emitter there.
 *
 * Copy never mentions money: every rendering goes through assertNoMoney().
 */
import { z } from "zod";
import { CLIMB_TIME_ZONE } from "./climb.js";
import { cornerRefSchema } from "./corners.js";
import type { CancelReason } from "./partyLeave.js";
import { PEOPLE_SEARCH_DEFAULT, PEOPLE_SEARCH_MAX, PEOPLE_SEARCH_MAX_CHARS, PEOPLE_SEARCH_MIN_CHARS, PERSON_RELATIONSHIPS, personSchema, searchText } from "./person.js";

// ---- categories and toggles ------------------------------------------------------------

/** What a person can turn off in Me, one toggle each, all on by default. */
export const NUDGE_CATEGORIES = ["parties", "corners", "people", "messages", "mentions", "climb", "account"] as const;
export type NudgeCategory = (typeof NUDGE_CATEGORIES)[number];
export const nudgeTogglesSchema = z.object(Object.fromEntries(NUDGE_CATEGORIES.map((c) => [c, z.boolean()])) as Record<NudgeCategory, z.ZodBoolean>);
export type NudgeToggles = z.infer<typeof nudgeTogglesSchema>;
/** Stored as the categories turned off; this is what Me shows. */
export const togglesFromOff = (off: readonly string[]): NudgeToggles =>
  Object.fromEntries(NUDGE_CATEGORIES.map((c) => [c, !off.includes(c)])) as NudgeToggles;

// ---- time zones and quiet hours --------------------------------------------------------

/** Everyone's zone until the app sends theirs. */
export const DEFAULT_TIME_ZONE = CLIMB_TIME_ZONE;
export const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false; // not an IANA zone this runtime knows
  }
};
/** An IANA zone (e.g. "Africa/Lagos", "Europe/London"), as the app reads it from the device. */
export const timeZoneSchema = z.string().min(1).max(64).refine(isTimeZone, { message: "an IANA time zone" });

/** The wall clock in a zone: hour 0–23 and the local date (YYYY-MM-DD). */
export function localClock(at: Date, tz: string): { day: string; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(at).map((p) => [p.type, p.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** The instant the local day containing `at` began in `tz` (what "a day" means for caps). */
export function startOfLocalDay(at: Date, tz: string): Date {
  const { hour, minute } = localClock(at, tz);
  const s = at.getUTCSeconds() * 1000 + at.getUTCMilliseconds();
  return new Date(at.getTime() - (hour * 60 + minute) * 60_000 - s);
}

/** Quiet hours wrap midnight (23:00–07:00 by default): from `startHour` until `endHour` the next morning. */
export function inQuietHours(at: Date, tz: string, q: { startHour: number; endHour: number }): boolean {
  const { hour } = localClock(at, tz);
  return q.startHour > q.endHour ? hour >= q.startHour || hour < q.endHour : hour >= q.startHour && hour < q.endHour;
}

// ---- the no-money guard ----------------------------------------------------------------

/**
 * A nudge never leads with money (the Home rule, and a store-review one): no currency, no amounts, no money
 * words. Counts ("Ada and 2 others", "starts in 5") are fine. Copy can carry what people typed (a party's
 * title); a nudge whose copy fails is recorded as skipped ("money"), never sent.
 */
const MONEY = [
  /[₦$£€]/,
  /\b(ngn|usd|naira|kobo)\b/i,
  /\b(cash|money|refund(ed|s)?|payout|withdraw(al)?|jackpot)\b/i,
  /\b\d{1,3}(,\d{3})+\b/, // 10,000
  /\b\d+(\.\d+)?\s?[km]\b/i, // 50k, 1.5m
];
export const mentionsMoney = (text: string) => MONEY.some((re) => re.test(text));
export class MoneyInNudge extends Error {
  constructor(public readonly text: string) {
    super(`nudge copy mentions money: "${text}"`);
  }
}
export function assertNoMoney(c: Pick<NudgeContent, "title" | "body" | "reason">): void {
  for (const text of [c.title, c.body, c.reason]) if (mentionsMoney(text)) throw new MoneyInNudge(text);
}

// ---- content ---------------------------------------------------------------------------

/** What every nudge carries, the same in the push and the banner. `reason` is the short "why you got this". */
export const nudgeContentSchema = z.object({ title: z.string(), body: z.string(), deepLink: z.string(), reason: z.string() });
export type NudgeContent = z.infer<typeof nudgeContentSchema>;

/** Someone a batched nudge is about ("Ada and 2 others"). */
export type NudgeActor = { id: string; name: string };
/** "Ada", "Ada and Kemi", "Ada and 2 others". */
export function actorsLine(actors: readonly NudgeActor[]): string {
  const [first, second] = actors;
  if (!first) return "Someone";
  if (actors.length === 1) return first.name;
  if (actors.length === 2) return `${first.name} and ${second.name}`;
  return `${first.name} and ${actors.length - 1} others`;
}

/**
 * A thread a nudge opens, by what the app looks it up by: a DM by the other person's handle, a crew by its id, a
 * party's chat by the party's id, a corner post's replies by the post's id (GET /corner-posts/:id/replies). A DM to
 * a brand carries the brand's id: a team member reads it acting as that brand (`?as=` in the link).
 */
export const NUDGE_THREAD_KINDS = ["dm", "crew", "party", "corner_post"] as const;
export const nudgeThreadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dm"), handle: z.string().min(1), brandId: z.string().uuid().optional() }),
  z.object({ kind: z.literal("crew"), crewId: z.string().uuid() }),
  z.object({ kind: z.literal("party"), partyId: z.string().uuid() }),
  z.object({ kind: z.literal("corner_post"), postId: z.string().uuid() }),
]);
export type NudgeThread = z.infer<typeof nudgeThreadSchema>;
const threadRef = (t: NudgeThread) =>
  t.kind === "dm" ? t.handle : t.kind === "crew" ? t.crewId : t.kind === "party" ? t.partyId : t.postId;
const THREAD_LINK = /^contestly:\/\/chats\/(dm|crew|party|corner_post)\/([^/?#]+)(?:\?as=([0-9a-f-]{36}))?$/;

/** A thread deep link back into its kind and reference (null if it isn't one): the one parser, for the app. */
export function parseThreadLink(link: string): NudgeThread | null {
  const m = THREAD_LINK.exec(link);
  if (!m) return null;
  const ref = decodeURIComponent(m[2]);
  const t = m[1] === "dm" ? { kind: "dm", handle: ref, brandId: m[3] } : m[1] === "crew" ? { kind: "crew", crewId: ref } : m[1] === "party" ? { kind: "party", partyId: ref } : { kind: "corner_post", postId: ref };
  const parsed = nudgeThreadSchema.safeParse(t);
  return parsed.success ? parsed.data : null;
}

/** Deep links (the app's scheme). */
export const DEEP_LINKS = {
  party: (id: string) => `contestly://party/${id}`,
  partyRoom: (id: string) => `contestly://party/${id}/room`,
  /** contestly://chats/<kind>/<reference>, e.g. contestly://chats/dm/kemz; parseThreadLink() reads it back. */
  thread: (t: NudgeThread) => `contestly://chats/${t.kind}/${encodeURIComponent(threadRef(t))}${t.kind === "dm" && t.brandId ? `?as=${t.brandId}` : ""}`,
  /** An invite to a crew you're not in yet, with Accept and Decline. Under chats/, so an app that doesn't know it opens Chats. */
  crewInvite: (crewId: string) => `contestly://chats/crew-invite/${crewId}`,
  corner: (id: string) => `contestly://corner/${id}`,
  profile: (handle: string) => `contestly://u/${handle}`,
  climb: () => "contestly://climb",
  home: () => "contestly://home",
  signUp: () => "contestly://sign-up",
  brand: (id: string) => `contestly://brand/${id}`,
  prize: (fulfilmentId: string) => `contestly://prize/${fulfilmentId}`,
  /** A Climb challenge from the challenger's side: who has played it, scores once you've played (GET /challenges/:id). */
  challenge: (id: string) => `contestly://challenge/${id}`,
} as const;

// ---- the kinds ------------------------------------------------------------------------

/**
 * A chat line in a push: the first line of the batch is the one quoted (`messageId`, by the batch's first actor);
 * the ones that came while it waited are counted in `more`, `lastMessageId` the latest of them.
 */
export type ChatLineData = { threadId: string; senderName: string; text: string; more: number; messageId: string; lastMessageId: string };

/** Each kind's data, as the emitter records it; the copy is rendered from it (and from the batch's actors). */
export type NudgeData = {
  party_starting: { partyId: string; title: string; minutes: 5 | 1 };
  party_live: { partyId: string; title: string };
  people_joined: { partyId: string; title: string };
  party_filling: { partyId: string; title: string; lane: string };
  corner_party: { partyId: string; title: string; cornerId: string; cornerName: string };
  mention: { thread: NudgeThread; where: string };
  /** A new DM. A brand's DM goes to its team, with the brand it was sent to. */
  dm_message: ChatLineData & { handle: string; brand?: { id: string; name: string } };
  /** A new line in a crew whose alerts this member turned on. */
  crew_message: ChatLineData & { crewId: string; crewName: string };
  /** `connected`: the inviter knows them (contacts, played together, a shared crew) when they asked. */
  crew_invite: { crewId: string; crewName: string; inviterName: string; connected: boolean };
  corner_reply: { cornerId: string; postId: string };
  corner_follow_ask: { cornerId: string; cornerName: string; hostName: string };
  corner_open: { cornerId: string };
  rival: { by: "head_to_head"; rivalHandle: string; rivalName: string; them: number; you: number } | { by: "climb"; rivalHandle: string; rivalName: string; stage: number };
  streak_risk: { days: number };
  /**
   * A party was cancelled, to everyone seated and (unless they cancelled it) its host, with why; joined/needed for
   * not_enough_players. Written in the cancel's transaction (refundAndCancel). Players had no entry, so no money words.
   */
  party_cancelled: { partyId: string; title: string; reason: CancelReason; forHost: boolean; joined?: number; needed?: number };
  /**
   * The host moved the start (PATCH /parties/:id) or started it now: to everyone seated. `when` is the new start in the
   * recipient's own zone, written when it's recorded; `startingNow` for start-now ("starting in 1 min").
   */
  party_rescheduled: { partyId: string; title: string; startsAt: string; when: string; startingNow?: { minutes: number } };
  /** fillPromptMinutes before the start with seats empty: to the host. */
  party_fill_prompt: { partyId: string; title: string; joined: number; max: number; minutes: number; canStart: boolean };
  guest_follow_up: { partyId: string; title: string };
  win_back: { personName: string; personHandle: string; what: string };
  /** A Climb challenge in your DMs (ADR 0020 decision 13); the card is already in the thread, so this is a push only. Never the score. */
  challenge_received: { challengeId: string; challengerName: string; challengerHandle: string; message?: string };
  /** To the challenger, when an invitee finishes their run: batched per challenge ("Ada and 2 others"), never the score. */
  challenge_finished: { challengeId: string };
  /** A brand's review (ADR 0017), to its owner and admins. */
  /** The brand's review, or a verified brand's new logo (with the admin's note when it's rejected): to its owner and admins. */
  verification_update: { brandId: string; brandName: string; outcome: "approved" | "changes_needed" | "logo_approved" | "logo_rejected"; note?: string };
  /** A goods prize the brand arranged: to the winner (`for: "winner"`) and the brand's hosts. */
  prize_ready: { fulfilmentId: string; partyId: string; title: string; brandName: string; for: "winner" | "brand" };
  /** Day 3 and 7 after a goods prize was awarded, while it isn't delivered: to both sides. */
  prize_delivery_due: { fulfilmentId: string; partyId: string; title: string; brandName: string; day: number; for: "winner" | "brand" };
};
export type NudgeKind = keyof NudgeData;

export interface NudgeKindDef<K extends NudgeKind> {
  category: NudgeCategory;
  /** A party the person joined or hosts, about to start or running: outside the daily push cap and quiet hours. */
  livePartyEvent?: boolean;
  /** A live-party event only sometimes (party_rescheduled: within the hour before its new start). */
  livePartyEventWhen?(data: NudgeData[K], now: Date): boolean;
  /** Outside the daily push cap (a chat line, held to its own gap instead). Quiet hours still apply. */
  outsideDailyCap?: boolean;
  /** Only worth a push: when the app is open something else already shows it (the unlock celebration), so no banner. */
  pushOnly?: boolean;
  /**
   * Listed in Chats › Activity (GET /me/activity) whatever happened to its push: the category's toggle turns
   * off the push and the banner, never the Activity entry. Only withdrawn, hidden (blocked, muted) and
   * no-longer-true nudges stay out.
   */
  inActivity?: boolean;
  /** At most this many sent a local day; `per: "ref"` counts per thing (a corner), else per kind. A config key, or a number. */
  perDay?: { max: number | keyof NudgeConfig; per?: "ref" };
  /** Batched: nudges with the same batch key wait so that at most one goes out every this many seconds, merged. */
  batchGap?: keyof NudgeConfig;
  /** Batched kinds whose data moves on as others fold in (a count of lines); without it only the actors add up. */
  merge?(waiting: NudgeData[K], next: NudgeData[K]): NudgeData[K];
  /** Past this many seconds after it was due, it's no longer true ("starts in 5"): skipped as stale. */
  staleAfterSeconds?: number;
  render(data: NudgeData[K], actors: readonly NudgeActor[]): NudgeContent;
}

/** The longest typed note (an admin's, a challenger's message) a nudge carries in its body. */
const NOTE_IN_BODY_CHARS = 140;
/** The note as the body, when it fits the no-money rule (else the push would be skipped); otherwise `fallback`. */
const noteOr = (note: string | undefined, fallback: string) =>
  note && !mentionsMoney(note) ? (note.length > NOTE_IN_BODY_CHARS ? `${note.slice(0, NOTE_IN_BODY_CHARS - 1)}…` : note) : fallback;
/** What people named or typed, when it fits the no-money rule; otherwise `fallback`, so the nudge still goes out. */
const safeOr = (text: string, fallback: string) => (mentionsMoney(text) ? fallback : text);
/** How much of a chat line a push shows. */
export const CHAT_LINE_IN_PUSH_CHARS = 80;
/** A chat line on one row, cut to what a push shows (whole characters, so an emoji is never split). */
export function chatSnippet(text: string): string {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > CHAT_LINE_IN_PUSH_CHARS ? `${chars.slice(0, CHAT_LINE_IN_PUSH_CHARS - 1).join("")}…` : chars.join("");
}
/** "On my way", "On my way … and 3 more". */
const chatLineBody = (d: ChatLineData) => `${safeOr(d.text, "Sent a message")}${d.more ? ` … and ${d.more} more` : ""}`;
/** A later line folds into the waiting one: counted, never quoted. The same line again (a retried job) changes nothing. */
const foldLine = <D extends ChatLineData>(waiting: D, next: D): D =>
  next.lastMessageId === waiting.lastMessageId ? waiting : { ...waiting, more: waiting.more + 1, lastMessageId: next.lastMessageId };
const VERIFICATION_COPY: Record<NudgeData["verification_update"]["outcome"], (d: NudgeData["verification_update"]) => { title: string; body: string }> = {
  approved: (d) => ({ title: `${d.brandName} is verified`, body: "Your corner is open and every kind of party is unlocked." }),
  changes_needed: (d) => ({ title: `${d.brandName} needs a few changes`, body: "See the reviewer's note and send it again." }),
  logo_approved: (d) => ({ title: `${d.brandName}'s new logo is live`, body: "It's on your brand, your corner and your parties now." }),
  logo_rejected: (d) => ({ title: `${d.brandName}'s new logo wasn't approved`, body: noteOr(d.note, "See the reviewer's note in settings and send another.") }),
};

const HOUR_MS = 60 * 60_000;
const minutesWord = (m: number) => (m === 1 ? "1 min" : `${m} min`);
/** party_cancelled's words, by reason and by who's reading (the host or a player). Never a refund: there were no entries. */
function cancelledCopy(d: NudgeData["party_cancelled"]): { title: string; body: string } {
  switch (d.reason) {
    case "not_enough_players": {
      const counts = d.joined !== undefined && d.needed !== undefined ? `${d.joined} of the ${d.needed} players it needed joined.` : "Not enough players joined.";
      return d.forHost
        ? { title: `${d.title} didn't start`, body: `${counts} Reschedule it or start a new one.` }
        : { title: `${d.title} didn't start`, body: `${counts} Find another party to play.` };
    }
    case "host_cancelled":
      return { title: `The host cancelled ${d.title}`, body: "Find another party to play." };
    case "admin_cancelled":
      return { title: `${d.title} was cancelled`, body: d.forHost ? "Contestly cancelled your party." : "Contestly cancelled it. Find another party to play." };
    case "unplayable_set":
      return d.forHost
        ? { title: `${d.title} didn't start`, body: "Its questions weren't ready at the start. Reschedule it and check them." }
        : { title: `${d.title} didn't start`, body: "Its questions weren't ready. Find another party to play." };
    case "technical":
      return { title: `${d.title} was interrupted`, body: d.forHost ? "Something went wrong on our side. Sorry. You can host it again." : "Something went wrong on our side. Sorry. Find another party to play." };
  }
}
/** Whether a nudge is a live-party event now (outside quiet hours and the daily cap). */
export const isLivePartyNudge = <K extends NudgeKind>(def: NudgeKindDef<K>, data: NudgeData[K], now: Date) =>
  !!def.livePartyEvent || !!def.livePartyEventWhen?.(data, now);

const kinds: { [K in NudgeKind]: NudgeKindDef<K> } = {
  party_starting: {
    category: "parties", livePartyEvent: true, staleAfterSeconds: 90,
    render: (d) => ({
      title: d.minutes === 5 ? `${d.title} starts in 5 minutes` : `${d.title} starts in a minute`,
      body: d.minutes === 5 ? "Get ready. The room opens soon." : "Everyone's gathering. Jump in now.",
      deepLink: DEEP_LINKS.partyRoom(d.partyId), reason: "You're in this party",
    }),
  },
  party_live: {
    category: "parties", livePartyEvent: true, staleAfterSeconds: 300,
    render: (d) => ({ title: `${d.title} is live`, body: "The first question is up. Join the round.", deepLink: DEEP_LINKS.partyRoom(d.partyId), reason: "You're in this party" }),
  },
  people_joined: {
    category: "people", batchGap: "peopleJoinedGapSeconds",
    render: (d, actors) => ({ title: `${actorsLine(actors)} joined ${d.title}`, body: "Your people are in. See who else is coming.", deepLink: DEEP_LINKS.party(d.partyId), reason: "Your people joined your party" }),
  },
  party_filling: {
    category: "parties", perDay: { max: 1 },
    render: (d) => ({ title: `${d.title} is filling up`, body: "It starts in a few minutes and seats are going.", deepLink: DEEP_LINKS.party(d.partyId), reason: `${d.lane}, your lane` }),
  },
  corner_party: {
    category: "corners", perDay: { max: "cornerPartyAlertsPerDay", per: "ref" },
    render: (d) => ({ title: `New party in ${d.cornerName}`, body: d.title, deepLink: DEEP_LINKS.party(d.partyId), reason: `You follow ${d.cornerName}` }),
  },
  mention: {
    category: "mentions", batchGap: "mentionBatchSeconds",
    render: (d, actors) => ({ title: `${actorsLine(actors)} mentioned you`, body: `In ${d.where}`, deepLink: DEEP_LINKS.thread(d.thread), reason: "You were mentioned" }),
  },
  dm_message: {
    category: "messages", outsideDailyCap: true, batchGap: "dmMessageGapSeconds", merge: foldLine,
    render: (d) => ({
      title: safeOr(d.senderName, "A new message"), body: chatLineBody(d),
      deepLink: DEEP_LINKS.thread({ kind: "dm", handle: d.handle, brandId: d.brand?.id }), reason: d.brand ? safeOr(`A message to ${d.brand.name}`, "A message to your brand") : "A message for you",
    }),
  },
  crew_message: {
    category: "messages", outsideDailyCap: true, batchGap: "crewMessageGapSeconds", merge: foldLine,
    render: (d) => ({
      title: safeOr(d.crewName, "Your crew"), body: `${safeOr(d.senderName, "Someone")}: ${chatLineBody(d)}`,
      deepLink: DEEP_LINKS.thread({ kind: "crew", crewId: d.crewId }), reason: "You turned on this crew's alerts",
    }),
  },
  crew_invite: {
    category: "people",
    render: (d) => ({
      title: `${safeOr(d.inviterName, "Someone")} invited you to ${safeOr(d.crewName, "their crew")}`,
      body: d.connected ? "Join for the crew's chat and board." : "You haven't played together yet. Have a look before you answer.",
      deepLink: DEEP_LINKS.crewInvite(d.crewId), reason: "A crew invite",
    }),
  },
  corner_reply: {
    category: "corners", batchGap: "replyBatchSeconds",
    render: (d, actors) => ({ title: `${actorsLine(actors)} replied to your post`, body: "See what they said.", deepLink: DEEP_LINKS.thread({ kind: "corner_post", postId: d.postId }), reason: "Replies to your corner post" }),
  },
  corner_follow_ask: {
    category: "corners",
    render: (d) => ({ title: `${d.hostName} asked you to follow ${d.cornerName}`, body: "Follow to hear when they open a party.", deepLink: DEEP_LINKS.corner(d.cornerId), reason: "The host asked you" }),
    inActivity: true,
  },
  corner_open: {
    category: "account", pushOnly: true,
    render: (d) => ({ title: "Your corner is open", body: "People can follow you now. Set it up and say hello.", deepLink: DEEP_LINKS.corner(d.cornerId), reason: "You unlocked your corner" }),
  },
  rival: {
    category: "people", perDay: { max: 1 },
    render: (d) => d.by === "head_to_head"
      ? { title: `${d.rivalName} took the lead on you`, body: `Head to head: ${d.them}–${d.you}. Time to win it back?`, deepLink: DEEP_LINKS.profile(d.rivalHandle), reason: "Your rival" }
      : { title: `${d.rivalName} climbed past your best`, body: `They reached stage ${d.stage}. Can you beat it?`, deepLink: DEEP_LINKS.climb(), reason: "One of your people" },
  },
  streak_risk: {
    category: "climb",
    render: (d) => ({ title: `Your ${d.days}-day streak ends at midnight`, body: "One run on The Climb keeps it going.", deepLink: DEEP_LINKS.climb(), reason: "Your streak" }),
  },
  party_cancelled: {
    category: "parties", inActivity: true,
    render: (d) => ({ ...cancelledCopy(d), deepLink: DEEP_LINKS.party(d.partyId), reason: d.forHost ? "Your party" : "You'd joined this party" }),
  },
  party_rescheduled: {
    category: "parties",
    livePartyEventWhen: (d, now) => new Date(d.startsAt).getTime() - now.getTime() <= HOUR_MS,
    render: (d) => d.startingNow
      ? { title: `${d.title} is starting in ${minutesWord(d.startingNow.minutes)}`, body: "The host is starting early. Get in the lobby.", deepLink: DEEP_LINKS.party(d.partyId), reason: "You're in this party" }
      : { title: `${d.title} has a new start time`, body: `It now starts ${d.when}.`, deepLink: DEEP_LINKS.party(d.partyId), reason: "You're in this party" },
  },
  party_fill_prompt: {
    category: "parties", livePartyEvent: true, staleAfterSeconds: 120,
    render: (d) => ({
      title: `${d.joined} of ${d.max} players are in for ${d.title}`,
      body: `It starts in ${minutesWord(d.minutes)}. ${d.canStart ? `Start with ${d.joined}, give it` : "Give it"} 10 more minutes, or change the seats.`,
      deepLink: DEEP_LINKS.party(d.partyId), reason: "You're hosting this party",
    }),
  },
  guest_follow_up: {
    category: "account",
    render: (d) => ({ title: "Keep your score next time", body: `You played ${d.title} as a guest. Sign up to save your scores and play with friends.`, deepLink: DEEP_LINKS.signUp(), reason: "You played as a guest" }),
  },
  challenge_received: {
    category: "people", pushOnly: true,
    render: (d) => ({
      title: `${d.challengerName} challenged you`, body: noteOr(d.message, "Beat their Climb run. Tap to play."),
      deepLink: DEEP_LINKS.thread({ kind: "dm", handle: d.challengerHandle }), reason: "A challenge for you",
    }),
  },
  challenge_finished: {
    category: "people", inActivity: true, batchGap: "challengeFinishedGapSeconds",
    render: (d, actors) => ({
      title: `${actorsLine(actors)} played your challenge`, body: "See who came out on top.",
      deepLink: DEEP_LINKS.challenge(d.challengeId), reason: "Your Climb challenge",
    }),
  },
  verification_update: {
    category: "account", inActivity: true,
    render: (d) => ({ ...VERIFICATION_COPY[d.outcome](d), deepLink: DEEP_LINKS.brand(d.brandId), reason: "Your brand's review" }),
  },
  prize_ready: {
    category: "account", inActivity: true,
    render: (d) => d.for === "winner"
      ? { title: `Your prize from ${d.title} is on its way`, body: `${d.brandName} has arranged it. Tap to see the details.`, deepLink: DEEP_LINKS.prize(d.fulfilmentId), reason: "You placed in this party" }
      : { title: `A prize from ${d.title} is arranged`, body: "Mark it delivered once the winner has it.", deepLink: DEEP_LINKS.prize(d.fulfilmentId), reason: `You host for ${d.brandName}` },
  },
  prize_delivery_due: {
    category: "account", inActivity: true,
    render: (d) => d.for === "winner"
      ? { title: `Did your prize from ${d.title} arrive?`, body: "Let us know if something's wrong.", deepLink: DEEP_LINKS.prize(d.fulfilmentId), reason: "You placed in this party" }
      : { title: `A prize from ${d.title} isn't delivered yet`, body: `It was awarded ${d.day} days ago. Arrange it or mark it delivered.`, deepLink: DEEP_LINKS.prize(d.fulfilmentId), reason: `You host for ${d.brandName}` },
  },
  win_back: {
    category: "people",
    render: (d) => ({ title: `${d.personName} ${d.what}`, body: "Your people are playing. Come back for a round.", deepLink: DEEP_LINKS.home(), reason: "What your people did" }),
  },
};
export const NUDGE_KINDS = kinds as { [K in NudgeKind]: NudgeKindDef<K> };
export const NUDGE_KIND_NAMES = Object.keys(kinds) as NudgeKind[];
export const nudgeKindSchema = z.enum(NUDGE_KIND_NAMES as [NudgeKind, ...NudgeKind[]]);

/** The copy for a kind, guarded: copy that mentions money throws. */
export function renderNudge<K extends NudgeKind>(kind: K, data: NudgeData[K], actors: readonly NudgeActor[] = []): NudgeContent {
  const content = (NUDGE_KINDS[kind] as NudgeKindDef<K>).render(data, actors);
  assertNoMoney(content);
  return content;
}

// ---- outcomes --------------------------------------------------------------------------

export const NUDGE_STATUSES = ["pending", "sending", "sent", "skipped", "withdrawn"] as const;
export type NudgeStatus = (typeof NUDGE_STATUSES)[number];
export const NUDGE_CHANNELS = ["push", "banner"] as const;
export type NudgeChannel = (typeof NUDGE_CHANNELS)[number];
/**
 * Why a nudge wasn't sent, logged on its record: the recommendation service tunes from these.
 * - toggle_off: its category is off. kind_cap: the kind's own cap. daily_cap: 3 pushes today already.
 * - quiet_hours: 23:00–07:00 where they are. no_device: no device with push allowed. push_failed: every send failed.
 * - not_needed: no longer true for them (in the room already; has a party within the hour). stale: due too long ago.
 * - in_app: a push-only nudge while the app is open. unavailable: the account is banned or deleted.
 * - money: its copy mentioned money (a party title, say), so it never goes out.
 */
export const NUDGE_SKIP_REASONS = ["toggle_off", "kind_cap", "daily_cap", "quiet_hours", "no_device", "push_failed", "not_needed", "stale", "in_app", "unavailable", "money", "blocked", "muted"] as const;
export type NudgeSkipReason = (typeof NUDGE_SKIP_REASONS)[number];

// ---- config ----------------------------------------------------------------------------

/** app_config "nudges". */
export const nudgeConfigSchema = z.object({
  /** Pushes a day (the person's local day) outside live-party events. */
  dailyPushCap: z.number().int().min(0).max(50),
  quietHours: z.object({ startHour: z.number().int().min(0).max(23), endHour: z.number().int().min(0).max(23) }),
  /** People joining your party: at most one nudge per party this often, the rest merged ("Ada and 2 others"). */
  peopleJoinedGapSeconds: z.number().int().min(0),
  mentionBatchSeconds: z.number().int().min(0),
  /** New DMs: at most one push per thread this often, later lines folded in ("… and 3 more"). */
  dmMessageGapSeconds: z.number().int().min(0),
  /** A crew's lines, for members with its alerts on: at most one push per crew this often. */
  crewMessageGapSeconds: z.number().int().min(0),
  replyBatchSeconds: z.number().int().min(0),
  /** Invitees finishing your Climb challenge: at most one nudge per challenge this often, the rest merged. */
  challengeFinishedGapSeconds: z.number().int().min(0),
  /** New-party alerts from one corner a day. */
  cornerPartyAlertsPerDay: z.number().int().min(1).max(20),
  /** After a party goes live, how long to wait before telling seated players who aren't in the room. */
  liveNudgeDelaySeconds: z.number().int().min(0).max(600),
  /** Filling up: share of seats taken, minutes to start, and the most people one party tells. */
  fillingUpShare: z.number().min(0.1).max(1),
  fillingUpMinutes: z.number().int().min(1).max(120),
  fillingUpMaxAudience: z.number().int().min(1).max(10_000),
  /** Asking players to follow your corner: how many a day, from players of your parties in this many days. */
  followAsksPerDay: z.number().int().min(0).max(500),
  followAskRecentDays: z.number().int().min(1).max(365),
  /** Win-back on these days without a session. */
  winBackDays: z.array(z.number().int().min(1).max(60)).max(4),
  /** The local hour the hourly sweep sends win-backs. */
  winBackLocalHour: z.number().int().min(0).max(23),
  guestFollowUpHours: z.number().int().min(1).max(168),
  /** Streak at risk this many hours before the streak's day ends. */
  streakRiskHoursBefore: z.number().int().min(1).max(12),
});
export type NudgeConfig = z.infer<typeof nudgeConfigSchema>;
export const DEFAULT_NUDGE_CONFIG: NudgeConfig = {
  dailyPushCap: 3,
  quietHours: { startHour: 23, endHour: 7 },
  peopleJoinedGapSeconds: 3600,
  mentionBatchSeconds: 60,
  dmMessageGapSeconds: 120,
  crewMessageGapSeconds: 300,
  replyBatchSeconds: 300,
  challengeFinishedGapSeconds: 600,
  cornerPartyAlertsPerDay: 2,
  liveNudgeDelaySeconds: 20,
  fillingUpShare: 0.6,
  fillingUpMinutes: 10,
  fillingUpMaxAudience: 500,
  followAsksPerDay: 20,
  followAskRecentDays: 30,
  winBackDays: [3, 7],
  winBackLocalHour: 18,
  guestFollowUpHours: 24,
  streakRiskHoursBefore: 3,
};

// ---- the API and the socket ------------------------------------------------------------

export const DEVICE_PLATFORMS = ["ios", "android", "web"] as const;
/** The OS's answer: granted, denied, or not asked yet (the app asks at the first concrete moment, never at launch). */
export const PUSH_PERMISSIONS = ["granted", "denied", "prompt"] as const;
/**
 * PUT /me/device: this install (the x-install-id header, required). Send it at launch and whenever the token
 * or the permission changes; `token` is null until push is allowed. `timeZone` updates the account's zone.
 */
export const deviceRegisterSchema = z.object({
  platform: z.enum(DEVICE_PLATFORMS),
  token: z.string().min(1).max(4096).nullable(),
  appVersion: z.string().min(1).max(40),
  permission: z.enum(PUSH_PERMISSIONS),
  timeZone: timeZoneSchema.optional(),
});
export type DeviceRegister = z.infer<typeof deviceRegisterSchema>;
export const deviceSchema = z.object({
  installId: z.string(), platform: z.enum(DEVICE_PLATFORMS), hasToken: z.boolean(), appVersion: z.string(),
  permission: z.enum(PUSH_PERMISSIONS), lastSeenAt: z.string().datetime(),
});

/**
 * The quiet hours in effect for a person: from `start` until `end` (the next morning when it wraps midnight), as
 * "HH:MM" on their own clock in `timeZone`. Null when the config has none (start and end the same hour). Pushes
 * hold back in them, except a party they're in starting or going live; banners in the open app don't.
 */
export const quietHoursSchema = z.object({ start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/), timeZone: z.string() });
export type QuietHours = z.infer<typeof quietHoursSchema>;
const hhmm = (hour: number) => `${String(hour).padStart(2, "0")}:00`;
export function quietHoursIn(q: NudgeConfig["quietHours"], timeZone: string): QuietHours | null {
  return q.startHour === q.endHour ? null : { start: hhmm(q.startHour), end: hhmm(q.endHour), timeZone };
}

/** GET /me/notifications, and what PATCH answers. PATCH takes any of the toggles and/or the zone. */
export const notificationSettingsSchema = z.object({ toggles: nudgeTogglesSchema, timeZone: z.string(), quietHours: quietHoursSchema.nullable() });
export const notificationSettingsPatchSchema = z.object({ toggles: nudgeTogglesSchema.partial().optional(), timeZone: timeZoneSchema.optional() })
  .refine((p) => p.toggles !== undefined || p.timeZone !== undefined, { message: "toggles or timeZone" });

/**
 * The in-app banner (MSG.nudge on the inbox room), the same content and deep link as the push would have had.
 * The push's data carries `nudgeId`, `kind` and `deepLink` too, so either way the app reports
 * POST /me/nudges/:id/opened (tapped) or /dismissed (swiped away or closed).
 */
export const nudgeMessageSchema = nudgeContentSchema.extend({
  id: z.string().uuid(), kind: nudgeKindSchema, category: z.enum(NUDGE_CATEGORIES), createdAt: z.string().datetime(),
});
export type NudgeMessage = z.infer<typeof nudgeMessageSchema>;
export const nudgeReportSchema = z.object({ id: z.string().uuid(), openedAt: z.string().datetime().nullable(), dismissedAt: z.string().datetime().nullable() });

/** The base name of a user's nudge channel; publish and subscribe with @contestly/queue's nudgeChannel(), which carries PUBSUB_PREFIX. */
export const nudgeUserChannel = (userId: string) => `nudge:user:${userId}`;
/** Realtime keeps a hash per party of who's connected to its room (user id → connections), for "not in the room". */
export const partyHereKey = (partyId: string) => `party:here:${partyId}`;
/**
 * Realtime keeps this key while a person has a thread open on screen (their inbox room streams it), for "in the
 * thread right now": set for THREAD_WATCH_TTL_SECONDS and refreshed, so a crashed room's keys go by themselves.
 */
export const threadWatchKey = (threadId: string, personId: string) => `chat:watching:${threadId}:${personId}`;
export const THREAD_WATCH_TTL_SECONDS = 45;
export const THREAD_WATCH_REFRESH_MS = 15_000;

/**
 * Asking people to follow your corner (corner setup and the corner page). GET /me/corner/invite-followers?q=:
 * with q (at least 2 characters, as people search), anyone signed up you can ask who matches; without, recent
 * players of your parties. Never anyone who already follows, nor anyone blocked either way, banned, deleted or
 * a guest. Each says whether this corner already asked them (once per corner, ever), with how many more asks
 * the corner can send today, and the corner itself (its name and colour, for the screen's header). POST it with the chosen ids: 422 not_eligible (details.userIds, details.reasons:
 * already_asked | already_following | not_found) or 429 follow_asks_limit (details.remainingToday) refuse the
 * whole request. The ask is a corners nudge and lists in Activity (GET /me/activity) whatever the toggle.
 */
export const FOLLOW_ASK_MAX_PER_REQUEST = 50;
export const followerInviteQuerySchema = z.object({
  q: z.string().optional().transform((q) => (q === undefined || searchText(q) === "" ? undefined : q))
    .pipe(z.string().transform(searchText).pipe(z.string().min(PEOPLE_SEARCH_MIN_CHARS).max(PEOPLE_SEARCH_MAX_CHARS)).optional()),
  limit: z.coerce.number().int().min(1).max(PEOPLE_SEARCH_MAX).default(PEOPLE_SEARCH_DEFAULT),
});
/** One person the host can ask: how the host knows them (crew, contacts, played together, or null) and how many of the host's finished parties they played. */
export const followAskCandidateSchema = personSchema.extend({
  relationship: z.enum(PERSON_RELATIONSHIPS).nullable(),
  partiesFinished: z.number().int(),
  alreadyAsked: z.boolean(),
});
export const followerInviteOptionsSchema = z.object({
  corner: cornerRefSchema.pick({ id: true, name: true, color: true }),
  players: z.array(followAskCandidateSchema), remainingToday: z.number().int(), dailyLimit: z.number().int(),
});
/**
 * GET /me/activity?before=&limit=: Chats › Activity, the nudges that list there (inActivity kinds), newest
 * first, with the people they're about. Unread until opened or dismissed (POST /me/nudges/:id/opened).
 */
export const ACTIVITY_PAGE_DEFAULT = 30;
export const activityQuerySchema = z.object({ before: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(ACTIVITY_PAGE_DEFAULT) });
export const activityItemSchema = z.object({
  id: z.string().uuid(),
  kind: nudgeKindSchema,
  category: z.enum(NUDGE_CATEGORIES),
  title: z.string(),
  body: z.string(),
  deepLink: z.string(),
  reason: z.string(),
  people: z.array(personSchema),
  unread: z.boolean(),
  createdAt: z.string().datetime(),
});
export const activityPageSchema = z.object({ items: z.array(activityItemSchema), before: z.string().uuid().nullable() });
export type ActivityItem = z.infer<typeof activityItemSchema>;
/** POST /me/activity/seen: they opened Activity, so its badge (GET /chats/unread's `activity`) counts from here. */
export const activitySeenSchema = z.object({ seenAt: z.string().datetime() });

export const followerInviteSchema = z.object({ userIds: z.array(z.string().uuid()).min(1).max(FOLLOW_ASK_MAX_PER_REQUEST) });
export const followerInviteResultSchema = z.object({ asked: z.number().int(), remainingToday: z.number().int() });
