/**
 * Party templates (ADR 0020): a head start, not a question source. A template is a fixed, prefilled list of
 * questions for an occasion (birthday, bridal shower, …): each question's text and, where the admin chose,
 * suggested options. The host always marks the right answer and can edit, add, delete or reorder anything; what they
 * publish is the party's own questions (partyQuestions.ts). Templates are versioned admin config like About you: every
 * save is a new immutable version and the newest is current; a party keeps its own copy of the template's name and
 * occasion, so editing or removing a template never changes a party made from it.
 *
 * The config also carries the rules for host-funded prizes: the caps per host type and the linked-winner hold.
 */
import { z } from "zod";
import { personSchema } from "./person.js";
import { MAX_PARTY_LANES, laneNameSchema } from "./lanes.js";
import { MAX_OPTION_CHARS, MAX_PARTY_QUESTIONS, MAX_QUESTION_CHARS, OPTION_COUNT, templateIdSchema as idSchema } from "./partyQuestions.js";

const KOBO_PER_NAIRA = 100;
const toKobo = (naira: number) => naira * KOBO_PER_NAIRA;

export {
  OPTION_COUNT, MAX_QUESTION_CHARS, MAX_OPTION_CHARS, MAX_EXPLANATION_CHARS, MIN_PARTY_QUESTIONS, MAX_PARTY_QUESTIONS, HOST_WRITTEN_FORMATS, partyQuestionSchema, templateRefSchema,
  type PartyQuestion, type TemplateRef,
} from "./partyQuestions.js";


/** Seconds per question a template (and a party) may run at. */
export const MIN_QUESTION_SECONDS = 5;
export const MAX_QUESTION_SECONDS = 60;

/** One of a template's questions: its text and, optionally, four suggested options (the host marks the right one). */
export const templateQuestionSchema = z.object({
  question: z.string().trim().min(3).max(MAX_QUESTION_CHARS),
  /** Empty: the host writes the options. Four: suggestions the host can keep, edit or replace. */
  options: z.array(z.string().trim().min(1).max(MAX_OPTION_CHARS)).refine((o) => o.length === 0 || o.length === OPTION_COUNT, { message: `no options, or ${OPTION_COUNT}` }).default([]),
});
export type TemplateQuestion = z.infer<typeof templateQuestionSchema>;

export const partyTemplateSchema = z.object({
  id: idSchema,
  /** The picker's name ("Birthday") and one-line pitch. */
  name: z.string().trim().min(2).max(40),
  pitch: z.string().trim().min(3).max(120),
  /** What it's for, as data (birthday, wedding, …): recommendations and discovery read it. */
  occasion: idSchema,
  /** The lanes a party made from it starts with (0 to 3, from the lanes config; the API checks they're offered on save). */
  lanes: z.array(laneNameSchema).max(MAX_PARTY_LANES).default([]),
  /** Hidden templates stay in the config (and in parties made from them) but aren't offered. */
  hidden: z.boolean().default(false),
  /** A sample written for dev and testing (the dev seed's): never offered in production. */
  sample: z.boolean().default(false),
  cover: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/), emoji: z.string().min(1).max(8) }),
  /** The default pace: seconds per question. */
  secondsPerQuestion: z.number().int().min(MIN_QUESTION_SECONDS).max(MAX_QUESTION_SECONDS),
  questions: z.array(templateQuestionSchema).min(1).max(MAX_PARTY_QUESTIONS),
});
export type PartyTemplate = z.infer<typeof partyTemplateSchema>;

/**
 * Who a curate party's caps are for (curateHostType() in packages/db/src/host.ts, the one place that decides).
 * Every host is a person today; row 8 gives verified brands their own, higher caps, which often run curate parties
 * with bigger prizes. Adding a host type adds a key here and a branch there.
 */
export const CURATE_HOST_TYPES = ["person", "brand"] as const;
export type CurateHostType = (typeof CURATE_HOST_TYPES)[number];

/** One host type's curate caps. */
export const curateCapsSchema = z.object({
  /** A pooled party's entry. */
  maxEntryKobo: z.number().int().positive(),
  /** A host-funded party's cash prize. */
  maxHostPrizeKobo: z.number().int().positive(),
  /** The most a party can put up: every seat's entry plus the host's cash prize (potCapKobo). */
  maxPotKobo: z.number().int().positive(),
});
export type CurateCaps = z.infer<typeof curateCapsSchema>;

/**
 * The rules for every party with money (ADR 0020: every host has seen every answer): caps on the entry, the host's
 * cash prize and the pot per host type, and the linked-winner hold (§9): a winner linked to the host whose cash
 * prize is above `linkedHoldThresholdKobo` has it held for an admin. Every one is admin config (party template
 * configs, versioned, logged; a party keeps a copy): no defaults here, so a stored set always states every number.
 * DEFAULT_HOST_WRITTEN_RULES is only the first version (db:seed; migration 0071 moves the stored rules to this shape).
 */
export const hostWrittenRulesSchema = z.object({
  capsByHost: z.object({ person: curateCapsSchema, brand: curateCapsSchema }),
  /** A linked winner's cash prize above this is held (0: every linked cash prize waits for an admin). */
  linkedHoldThresholdKobo: z.number().int().min(0),
  /** A block between host and winner made this many days or fewer before the party counts as a link (a block is no alibi). */
  recentBlockDays: z.number().int().min(0).max(90),
  /** invited_new: an account younger than this that came in through the host's invite counts as linked. */
  newAccountDays: z.number().int().min(0).max(365),
  /**
   * The IP link: both accounts used the IP between this many hours before the party and its end, and no more than
   * `maxAccountsPerIp` accounts did in that window (more is a carrier's shared address, not a household).
   */
  ipWindowHoursBefore: z.number().int().min(0).max(24 * 30),
  maxAccountsPerIp: z.number().int().min(2).max(1000),
});
export type HostWrittenRules = z.infer<typeof hostWrittenRulesSchema>;
const PERSON_CAPS: CurateCaps = { maxEntryKobo: toKobo(1_000), maxHostPrizeKobo: toKobo(50_000), maxPotKobo: toKobo(50_000) };
export const DEFAULT_HOST_WRITTEN_RULES: HostWrittenRules = {
  // Brands start at a person's caps; the stored config raises them (row 8, migration 0058).
  capsByHost: { person: PERSON_CAPS, brand: PERSON_CAPS },
  // The starting threshold is ₦0 (row 2b): every linked cash prize waits for an admin.
  linkedHoldThresholdKobo: 0,
  recentBlockDays: 7,
  newAccountDays: 14,
  ipWindowHoursBefore: 24,
  maxAccountsPerIp: 5,
};

export const partyTemplatesConfigSchema = z.object({
  /** In picker order: reordering is reordering this list, removing is leaving one out. */
  templates: z.array(partyTemplateSchema).max(50),
  rules: hostWrittenRulesSchema,
}).superRefine((c, ctx) => {
  const ids = new Set<string>();
  c.templates.forEach((t, i) => {
    if (ids.has(t.id)) ctx.addIssue({ code: "custom", path: ["templates", i, "id"], message: `template id "${t.id}" is used twice` });
    ids.add(t.id);
  });
});
export type PartyTemplatesConfig = z.infer<typeof partyTemplatesConfigSchema>;

/** A party's copy of the template it was made from (parties.template): editing or removing the template never changes it. */
export const partyTemplateCopySchema = z.object({ id: z.string(), version: z.number().int(), name: z.string(), occasion: z.string() });
export type PartyTemplateCopy = z.infer<typeof partyTemplateCopySchema>;
export const templateCopy = (t: PartyTemplate, version: number): PartyTemplateCopy => ({ id: t.id, version, name: t.name, occasion: t.occasion });

/**
 * The create-party fields a template fills in when the host leaves them out: its pace and cover. Its questions are
 * the builder's head start; what's published is the host's own list (POST /parties `questions`).
 */
/** What a template lays under a party made from it: its pace, cover and lanes (the API keeps only the ones still offered). */
export const templatePrefill = (t: PartyTemplate) => ({ secondsPerQuestion: t.secondsPerQuestion, coverColor: t.cover.color, coverEmoji: t.cover.emoji, lanes: t.lanes });

/** Why a party's stakes are refused by its host type's caps (checkPrizeCaps). */
export const PRIZE_CAP_ERRORS = ["curate_entry_above_cap", "curate_prize_above_cap", "curate_pot_above_cap"] as const;
export type PrizeCapError = (typeof PRIZE_CAP_ERRORS)[number];

export type PrizeCapInput = { funding: "pooled" | "host"; entryKobo: number; hostPoolKobo: number; prizeKind: "cash" | "product" | "experience"; maxPlayers: number };

/** The most a party's pot can reach: every seat's entry (a full party) plus the host's cash prize. */
export const potCapKobo = (s: PrizeCapInput) =>
  (s.funding === "pooled" ? s.entryKobo * s.maxPlayers : 0) + (s.funding === "host" && s.prizeKind === "cash" ? s.hostPoolKobo : 0);

/** Free: a pooled party with no entry. A host-funded party always has a prize (cash, or a verified brand's goods). */
export const isFreeParty = (s: Pick<PrizeCapInput, "funding" | "entryKobo">) => s.funding === "pooled" && s.entryKobo === 0;

/**
 * Every party's host has seen every answer (ADR 0020 §4), so every party with money stays inside its host type's
 * caps: the entry (when entries return), the host's cash prize and the most the pot can reach. Errors in
 * PRIZE_CAP_ERRORS order; none means it holds.
 */
export function checkPrizeCaps(s: PrizeCapInput, caps: CurateCaps): PrizeCapError[] {
  const errors = new Set<PrizeCapError>();
  if (s.funding === "pooled" && s.entryKobo > caps.maxEntryKobo) errors.add("curate_entry_above_cap");
  if (s.funding === "host" && s.prizeKind === "cash" && s.hostPoolKobo > caps.maxHostPrizeKobo) errors.add("curate_prize_above_cap");
  if (potCapKobo(s) > caps.maxPotKobo) errors.add("curate_pot_above_cap");
  return PRIZE_CAP_ERRORS.filter((e) => errors.has(e));
}

/** GET /party-templates: the templates offered now (hidden ones left out, samples outside dev), in order. */
export const partyTemplatesResponseSchema = z.object({
  version: z.number().int(),
  templates: z.array(partyTemplateSchema.omit({ hidden: true, sample: true })),
});
export type PartyTemplatesResponse = z.infer<typeof partyTemplatesResponseSchema>;

/** GET/PUT /admin/party-templates: one version of the whole config. */
export const partyTemplatesVersionSchema = z.object({ version: z.number().int(), config: partyTemplatesConfigSchema, createdAt: z.string() });
export type PartyTemplatesVersion = z.infer<typeof partyTemplatesVersionSchema>;
export const adminPartyTemplatesBodySchema = z.object({ config: z.unknown(), reason: z.string().trim().min(3).max(500) });

/** POST /admin/party-templates/preview: one template as the builder would offer it, against the current config or a draft. */
export const adminPartyTemplatePreviewSchema = z.object({ templateId: idSchema, config: z.unknown().optional() });
export const adminPartyTemplatePreviewResponseSchema = z.object({
  template: partyTemplateSchema,
  /** The create-party fields it prefills. */
  prefill: z.object({ secondsPerQuestion: z.number().int(), coverColor: z.string(), coverEmoji: z.string() }),
  /** Plain warnings for the admin (none means a host can use it as it is). */
  problems: z.array(z.string()),
});

/** What the admin preview warns about. Pure, so the console can show it while editing too. */
export function templateProblems(t: PartyTemplate, unsafe: (text: string) => boolean): string[] {
  const out: string[] = [];
  if (t.questions.length < 3) out.push(`${t.questions.length} question(s): a party needs at least 3 to publish, so the host has to add more`);
  t.questions.forEach((q, i) => {
    if ([q.question, ...q.options].some(unsafe)) out.push(`question ${i + 1} has words the chat filter masks: a host couldn't publish it as it is`);
    if (q.options.length && new Set(q.options.map((o) => o.trim().toLowerCase())).size !== q.options.length) out.push(`question ${i + 1} suggests the same option twice`);
  });
  return out;
}

// ---- held prizes (linked winners, ADR 0020 §9) -----------------------------------------------------

/**
 * How a winner is linked to the host, from the raw relationships (never yourPeople(), which drops blocked pairs):
 * crew mates, contacts either way, played together within yourPeopleDays, a block between them made shortly
 * before the party, a new account that came in through the host's invite, or the same install id or IP.
 */
export const PRIZE_LINK_KINDS = ["crew", "contact", "played_with", "recent_block", "invited_new", "install", "ip"] as const;
export type PrizeLinkKind = (typeof PRIZE_LINK_KINDS)[number];
export const HELD_PRIZE_STATUSES = ["held", "cleared", "rejected"] as const;
export type HeldPrizeStatus = (typeof HELD_PRIZE_STATUSES)[number];
export const HELD_PRIZE_DECISIONS = ["clear", "reject"] as const;
export type HeldPrizeDecision = (typeof HELD_PRIZE_DECISIONS)[number];

/** The evidence an admin reviews: how the winner is linked to the host, and the threshold the prize was over. Older rows carried more. */
export const heldPrizeEvidenceSchema = z.object({
  links: z.array(z.enum(PRIZE_LINK_KINDS)),
  thresholdKobo: z.number().int().nullable().default(null),
}).passthrough();
export type HeldPrizeEvidence = z.infer<typeof heldPrizeEvidenceSchema>;

/** What a reject did with the money: passed to the next placed player, back to the host, or refunded to the other seats. */
export const heldPrizeOutcomeSchema = z.object({
  kind: z.enum(["passed_on", "returned_to_host", "refunded", "forfeited"]),
  to: z.array(z.object({ userId: z.string().uuid(), amountKobo: z.number().int() })),
});
export type HeldPrizeOutcome = z.infer<typeof heldPrizeOutcomeSchema>;

export const adminHeldPrizeSchema = z.object({
  id: z.string().uuid(),
  party: z.object({ id: z.string().uuid(), title: z.string(), funding: z.enum(["pooled", "host"]), endedAt: z.string().nullable() }),
  winner: personSchema,
  host: personSchema,
  place: z.number().int(),
  amountKobo: z.number().int(),
  status: z.enum(HELD_PRIZE_STATUSES),
  evidence: heldPrizeEvidenceSchema,
  decidedBy: personSchema.nullable(),
  reason: z.string().nullable(),
  decidedAt: z.string().nullable(),
  outcome: heldPrizeOutcomeSchema.nullable(),
  createdAt: z.string(),
});
export type AdminHeldPrize = z.infer<typeof adminHeldPrizeSchema>;
export const adminHeldPrizesQuerySchema = z.object({ status: z.enum(HELD_PRIZE_STATUSES).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) });
export const adminHeldPrizesResponseSchema = z.object({ prizes: z.array(adminHeldPrizeSchema) });
export const heldPrizeDecisionSchema = z.object({ reason: z.string().trim().min(3).max(500) });
/**
 * POST …/clear or …/reject → the prize as it now stands; `replayed` when it had already been decided that way. One
 * admin decides (ADR 0020 §9), never the host, the winner or anyone the decision pays; with a reason, logged.
 */
export const heldPrizeDecisionResponseSchema = z.object({ prize: adminHeldPrizeSchema, replayed: z.boolean() });

// ---- the starting set ------------------------------------------------------------------------------
// Version 1 has no templates; migration 0074 adds the launch set (packages/db/seed/launch-templates.json), in
// production and dev alike, and the team edits it in the console. The samples below are test fixtures (marked
// `sample`, never offered in production).

export const DEFAULT_PARTY_TEMPLATES: PartyTemplatesConfig = { rules: DEFAULT_HOST_WRITTEN_RULES, templates: [] };

const SAMPLE = { hidden: false, sample: true, lanes: [] as string[] };
export const SAMPLE_PARTY_TEMPLATES: PartyTemplate[] = [
  {
    ...SAMPLE, id: "birthday", name: "Birthday", occasion: "birthday", pitch: "How well does everyone know the birthday star?",
    cover: { color: "#FF6B9A", emoji: "🎂" }, secondsPerQuestion: 20,
    questions: [
      { question: "What is [name]'s go-to order at a restaurant?", options: [] },
      { question: "Which city was [name] born in?", options: [] },
      { question: "What did [name] want to be when they grew up?", options: ["A doctor", "A footballer", "A musician", "A pilot"] },
      { question: "What is [name]'s favourite song right now?", options: [] },
      { question: "Which cake flavour would [name] pick?", options: ["Chocolate", "Red velvet", "Vanilla", "Carrot"] },
    ],
  },
  {
    ...SAMPLE, id: "bridal-shower", name: "Bridal shower", occasion: "wedding", pitch: "Test the squad on the bride, the groom and the big day.",
    cover: { color: "#F2B8C6", emoji: "💍" }, secondsPerQuestion: 20,
    questions: [
      { question: "Where did [name] and [name] first meet?", options: ["At church", "At school", "At work", "Online"] },
      { question: "Who said \"I love you\" first?", options: [] },
      { question: "What was their first date?", options: [] },
      { question: "Where are they dreaming of for the honeymoon?", options: ["Zanzibar", "Dubai", "Paris", "Cape Town"] },
    ],
  },
  {
    ...SAMPLE, id: "game-night", name: "Game night", occasion: "game-night", lanes: ["General knowledge"], pitch: "Bragging rights and a few questions only your crew can answer.",
    cover: { color: "#7B5CFF", emoji: "🎲" }, secondsPerQuestion: 15,
    questions: [
      { question: "Who won the last game night?", options: [] },
      { question: "Which game does [name] always insist on playing?", options: ["Ludo", "Whot", "Monopoly", "Scrabble"] },
      { question: "Who is the sorest loser in this group?", options: [] },
    ],
  },
];
