import { z } from "zod";

/** A person as a face, a list row or a mention shows them. */
export const personSchema = z.object({
  id: z.string().uuid(),
  handle: z.string(),
  displayName: z.string(),
  avatarEmoji: z.string(),
  isVerified: z.boolean(),
});
export type Person = z.infer<typeof personSchema>;

// ---- people search (GET /users/search) ---------------------------------------------------

/** How you know someone, closest first: what a search row says under the name. `you_message_each_other`: an accepted DM, or one you've both written in (22 Dec 2026). */
export const PERSON_RELATIONSHIPS = ["in_your_crew", "in_your_contacts", "you_message_each_other", "played_with_you"] as const;
export type PersonRelationship = (typeof PERSON_RELATIONSHIPS)[number];

/** What's searched: a leading @ and extra spaces dropped. Folding (case, accents) is the database's. */
export const searchText = (q: string) => q.trim().replace(/^@+/, "").replace(/\s+/g, " ").trim();
export const PEOPLE_SEARCH_MIN_CHARS = 2;
export const PEOPLE_SEARCH_MAX_CHARS = 40;
export const PEOPLE_SEARCH_DEFAULT = 20;
export const PEOPLE_SEARCH_MAX = 50;
const searchQ = z.string().transform(searchText).pipe(z.string().min(PEOPLE_SEARCH_MIN_CHARS).max(PEOPLE_SEARCH_MAX_CHARS));

/**
 * `for=crew:<id>` (its creator or an admin) or `for=crew:new` (a crew you're making): each result says whether they can be invited.
 * `for=challenge`: each result says whether you can challenge them to beat one of your Climb runs.
 */
const searchFor = z.union([
  z.literal("challenge").transform(() => ({ kind: "challenge" as const })),
  z.string().regex(/^crew:(new|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
    .transform((s) => ({ kind: "crew" as const, crewId: s === "crew:new" ? null : s.slice("crew:".length) })),
]);
export type PeopleSearchFor = z.output<typeof searchFor>;

/** GET /users/search?q=&limit=&for=: a prefix of the handle, the name, or a word of the name; case and accents don't matter. */
export const peopleSearchQuerySchema = z.object({
  q: searchQ,
  limit: z.coerce.number().int().min(1).max(PEOPLE_SEARCH_MAX).default(PEOPLE_SEARCH_DEFAULT),
  for: searchFor.optional(),
});

/**
 * Why POST /crews/:id/invites (and POST /crews with inviteUserIds) refuses, for the whole request, naming who it was about
 * (details.userIds; not for invite_limit). In the order they're checked:
 * - cannot_invite (403): not someone who can be in a crew, or blocked either way (never said which).
 * - invites_people_only (403): they only take crew invites from people they're connected to, and you aren't.
 * - recently_declined (409): they said no to this crew in the last CREW_INVITE_DECLINE_DAYS.
 * - invite_limit (429, details.retryAfterSeconds): too many invites to people you aren't connected to in 24 hours.
 */
export const CREW_INVITE_REFUSALS = ["cannot_invite", "invites_people_only", "recently_declined", "invite_limit"] as const;
export type CrewInviteRefusal = (typeof CREW_INVITE_REFUSALS)[number];

/** Where a search result stands with the crew: in it, asked already, free to invite, or not (with which refusal it would be). */
export const crewInviteMarkSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["member", "invited", "can_invite"]) }),
  z.object({ state: z.literal("refused"), reason: z.enum(CREW_INVITE_REFUSALS) }),
]);
export type CrewInviteMark = z.infer<typeof crewInviteMarkSchema>;

/**
 * Why someone can't be challenged (POST /challenges' 403 cannot_challenge carries it as details.reason, and a for=challenge
 * search marks it): brand (brands don't play the Climb), cannot_message (the DM rule refuses: the card goes in your DM).
 * Search never shows you, guests, banned accounts or anyone blocked either way, so those never appear as a mark.
 */
export const CHALLENGE_REFUSALS = ["brand", "cannot_message"] as const;
export type ChallengeRefusal = (typeof CHALLENGE_REFUSALS)[number];
export const challengeMarkSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("can_challenge") }),
  z.object({ state: z.literal("refused"), reason: z.enum(CHALLENGE_REFUSALS) }),
]);
export type ChallengeMark = z.infer<typeof challengeMarkSchema>;

/** One result: the person, how you know them, and whether you can message them (dmPermission()). */
export const foundPersonSchema = personSchema.extend({
  /** A brand's account (ADR 0017): shown as a brand, messaged only if you've joined its parties. */
  isBrand: z.boolean(),
  /** One of your people (crew, contacts, played with lately, you message each other): these come first. */
  yourPeople: z.boolean(),
  relationship: z.enum(PERSON_RELATIONSHIPS).nullable(),
  /** A message would get through: directly, or as a request. */
  canMessage: z.boolean(),
  /** A first message would be a request they accept (a few text lines, no voice). */
  messageIsRequest: z.boolean(),
  /** Only with for=crew:…. */
  crewInvite: crewInviteMarkSchema.optional(),
  /** Only with for=challenge. A request (messageIsRequest) still counts: the card waits in their requests. */
  challenge: challengeMarkSchema.optional(),
});
export type FoundPerson = z.infer<typeof foundPersonSchema>;
/**
 * → { people }: your people first, then an exact handle, then the rest by name. Never you, guests, banned or
 * deleted accounts, or anyone blocked either way. 429 rate_limited past the per-user limit.
 */
/** GET /me/people: your people (crew mates, contacts, played with lately, you message each other), each with the closest tie, by name. */
export const yourPeopleResponseSchema = z.object({
  people: z.array(personSchema.extend({ relationship: z.enum(PERSON_RELATIONSHIPS) })),
});
export type YourPeopleResponse = z.infer<typeof yourPeopleResponseSchema>;

export const peopleSearchResponseSchema = z.object({ people: z.array(foundPersonSchema) });
export type PeopleSearchResponse = z.infer<typeof peopleSearchResponseSchema>;
