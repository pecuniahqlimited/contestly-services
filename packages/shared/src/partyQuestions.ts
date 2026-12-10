/**
 * A party's own questions (ADR 0020): every one written by the host, from scratch or from a template, in one of the
 * host-written formats (pick one, pick all, order, match; never a picture, which would need image uploads). The server
 * keeps them with the party and never sends an answer to a player before the round closes. Kept apart from
 * templates.ts so the root's createPartySchema doesn't pull the templates contract into the app's startup.
 */
import { z } from "zod";
import { hasProfanity } from "./chat.js";
import { QUESTION_FORMATS, type QuestionFormat } from "./questionKinds.js";
import { personSchema } from "./person.js";

/** Pick one and pick all: four options. */
export const OPTION_COUNT = 4;
/** Order: this many items, written in the right order. Match: this many pairs. */
export const MIN_ORDER_ITEMS = 3;
export const MAX_ORDER_ITEMS = 6;
export const MIN_MATCH_PAIRS = 3;
export const MAX_MATCH_PAIRS = 6;
export const MAX_QUESTION_CHARS = 200;
export const MAX_OPTION_CHARS = 80;
export const MAX_EXPLANATION_CHARS = 300;
/** A party publishes with at least this many questions, and never holds more. */
export const MIN_PARTY_QUESTIONS = 3;
export const MAX_PARTY_QUESTIONS = 30;

/** What hosts write (ADR 0020 §12, widened 1 Dec 2026): every grader but picture. */
export const HOST_WRITTEN_FORMATS = ["pick_one", "pick_all", "order", "match"] as const satisfies readonly QuestionFormat[];
export type HostWrittenFormat = (typeof HOST_WRITTEN_FORMATS)[number];

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const allDifferent = (xs: string[]) => xs.every((x, i) => xs.findIndex((y) => sameText(x, y)) === i);
const text = z.string().trim().min(1).max(MAX_OPTION_CHARS);
const common = {
  question: z.string().trim().min(3).max(MAX_QUESTION_CHARS),
  /** The explanation (ⓘ) shows only if the host wrote one. */
  explanation: z.string().trim().max(MAX_EXPLANATION_CHARS).optional(),
};
const options = z.array(text).length(OPTION_COUNT).refine(allDifferent, { message: "the four options must all be different" });

/** Each format as the host writes it: the answer in its plainest form (the server shuffles what players see). */
export const hostQuestionSchemas = {
  pick_one: z.object({ format: z.literal("pick_one"), ...common, options, correctIndex: z.number().int().min(0).max(OPTION_COUNT - 1) }),
  pick_all: z.object({
    format: z.literal("pick_all"), ...common, options,
    /** Every right option, at least one. */
    correctIndexes: z.array(z.number().int().min(0).max(OPTION_COUNT - 1)).min(1).max(OPTION_COUNT).refine((xs) => new Set(xs).size === xs.length, { message: "each right option once" }),
  }),
  /** In the right order, first to last. */
  order: z.object({ format: z.literal("order"), ...common, items: z.array(text).min(MIN_ORDER_ITEMS).max(MAX_ORDER_ITEMS).refine(allDifferent, { message: "the items must all be different" }) }),
  /** Each left item with the right item it matches. */
  match: z.object({
    format: z.literal("match"), ...common,
    pairs: z.array(z.object({ left: text, right: text })).min(MIN_MATCH_PAIRS).max(MAX_MATCH_PAIRS)
      .refine((ps) => allDifferent(ps.map((p) => p.left)) && allDifferent(ps.map((p) => p.right)), { message: "each side's items must all be different" }),
  }),
} as const satisfies Record<HostWrittenFormat, z.ZodTypeAny>;

/** One question as the host writes it. A question with no format is pick one (how every client wrote them before). */
export const partyQuestionSchema = z.preprocess(
  (v) => (v && typeof v === "object" && !("format" in v) ? { ...v, format: "pick_one" } : v),
  z.discriminatedUnion("format", [hostQuestionSchemas.pick_one, hostQuestionSchemas.pick_all, hostQuestionSchemas.order, hostQuestionSchemas.match]),
);
export type PartyQuestion = z.infer<typeof partyQuestionSchema>;
/** What a caller may send: the format can be left out for pick one. */
export type PartyQuestionInput = PartyQuestion | (Omit<z.infer<typeof hostQuestionSchemas.pick_one>, "format"> & { format?: "pick_one" });

/** A shuffle that never leaves every item where it was (n ≥ 2), so the answer is never the order shown. */
export function shuffledIndexes(n: number, random: () => number = Math.random): number[] {
  const idx = Array.from({ length: n }, (_, i) => i);
  if (n < 2) return idx;
  do {
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [idx[i], idx[j]] = [idx[j], idx[i]];
    }
  } while (idx.every((v, i) => v === i));
  return idx;
}

/**
 * The stored payload (packages/game's schemas) for what the host wrote. Order shows its items shuffled with the right
 * order as indexes into them; match shows the right side shuffled with each left item's index into it.
 */
export function partyQuestionPayload(input: PartyQuestionInput, random: () => number = Math.random) {
  const q = (input.format ? input : { ...input, format: "pick_one" }) as PartyQuestion;
  switch (q.format) {
    case "pick_one":
      return { format: q.format, payload: { question: q.question, options: [...q.options], correctIndex: q.correctIndex } };
    case "pick_all":
      return { format: q.format, payload: { question: q.question, options: [...q.options], correctIndexes: [...q.correctIndexes].sort((a, b) => a - b) } };
    case "order": {
      // shown[k] is the written item at position k; the right order lists positions of items 0…n-1.
      const shown = shuffledIndexes(q.items.length, random);
      return { format: q.format, payload: { question: q.question, items: shown.map((i) => q.items[i]), correctOrder: q.items.map((_, i) => shown.indexOf(i)) } };
    }
    case "match": {
      const shown = shuffledIndexes(q.pairs.length, random);
      return { format: q.format, payload: { question: q.question, left: q.pairs.map((p) => p.left), right: shown.map((i) => q.pairs[i].right), pairs: q.pairs.map((_, i) => shown.indexOf(i)) } };
    }
  }
}

/** Back from a stored payload to what the host wrote (the host's team reads it this way). Null for a format hosts don't write. */
export function partyQuestionFromPayload(format: QuestionFormat, payload: unknown, explanation: string | null): PartyQuestion | null {
  const p = payload as Record<string, unknown>;
  const extra = explanation ? { explanation } : {};
  switch (format) {
    case "pick_one":
      return { format, question: p.question as string, options: p.options as string[], correctIndex: p.correctIndex as number, ...extra };
    case "pick_all":
      return { format, question: p.question as string, options: p.options as string[], correctIndexes: p.correctIndexes as number[], ...extra };
    case "order": {
      const items = p.items as string[];
      return { format, question: p.question as string, items: (p.correctOrder as number[]).map((i) => items[i]), ...extra };
    }
    case "match": {
      const right = p.right as string[];
      return { format, question: p.question as string, pairs: (p.left as string[]).map((left, i) => ({ left, right: right[(p.pairs as number[])[i]] })), ...extra };
    }
    default:
      return null;
  }
}

/** Every word of a question, as the host wrote it. */
export function questionTexts(q: PartyQuestionInput): string[] {
  const body = q.format === "order" ? q.items : q.format === "match" ? q.pairs.flatMap((p) => [p.left, p.right]) : q.options;
  return [q.question, ...body, q.explanation ?? ""];
}

/**
 * The checks without a model (ADR 0020 §8): every word of the question through the chat profanity word list. True
 * when any of it would be masked in chat.
 */
export const questionTextUnsafe = (q: PartyQuestionInput) => questionTexts(q).some(hasProfanity);

/** Refused with this, and `details.index`: the first question (0-based) whose words the word list caught. */
export const QUESTION_TEXT_UNSAFE = "question_text_unsafe";
/** The first unsafe question's index, or -1. */
export const firstUnsafeQuestion = (qs: PartyQuestionInput[]) => qs.findIndex(questionTextUnsafe);

/**
 * A placeholder a template leaves for the host to fill in: a word or a few in square brackets, letters first
 * ([name], [bride], [groom], [grandma]). A party can't be published while one is left (ADR 0020 as built, 0074).
 */
export const PLACEHOLDER_PATTERN = /\[[A-Za-z][A-Za-z0-9 _'-]{0,29}\]/g;
/** Every placeholder in a text, in order ("[name]", …). */
export const placeholdersIn = (text: string): string[] => text.match(PLACEHOLDER_PATTERN) ?? [];

/** Refused with this, and `details: { index, placeholder }`: the first question (0-based) that still has a placeholder. */
export const PLACEHOLDER_LEFT = "placeholder_left";
/** The first question still holding a placeholder, and that placeholder; null when every one is filled in. */
export function firstPlaceholderLeft(qs: PartyQuestionInput[]): { index: number; placeholder: string } | null {
  for (const [index, q] of qs.entries()) {
    const placeholder = questionTexts(q).flatMap(placeholdersIn)[0];
    if (placeholder) return { index, placeholder };
  }
  return null;
}

/** A template's id (and an occasion's): lowercase letters, digits, _ or -. */
export const templateIdSchema = z.string().trim().regex(/^[a-z0-9_-]{1,40}$/, "lowercase letters, digits, _ or -");

/** POST /parties `template`: which template, in the version the builder showed (it must still exist in that version). */
export const templateRefSchema = z.object({ id: templateIdSchema, version: z.number().int().positive() });
export type TemplateRef = z.infer<typeof templateRefSchema>;

/** A party's question as the host's team sees it (GET /parties/:id/questions): as written, the answer included. */
const viewFields = { id: z.string().uuid(), idx: z.number().int(), status: z.enum(["pending", "played", "voided"]) };
export const hostViewQuestionSchema = z.discriminatedUnion("format", [
  hostQuestionSchemas.pick_one.extend(viewFields), hostQuestionSchemas.pick_all.extend(viewFields),
  hostQuestionSchemas.order.extend(viewFields), hostQuestionSchemas.match.extend(viewFields),
]);
export type HostViewQuestion = z.infer<typeof hostViewQuestionSchema>;
export const partyQuestionsResponseSchema = z.object({ questions: z.array(hostViewQuestionSchema) });
/** POST /parties/:id/questions → 201. */
export const partyQuestionCreatedSchema = z.object({ id: z.string().uuid(), idx: z.number().int() });
/** PUT /parties/:id/questions/order: every question's id, in the new play order. */
export const reorderQuestionsSchema = z.object({ ids: z.array(z.string().uuid()).min(MIN_PARTY_QUESTIONS).max(MAX_PARTY_QUESTIONS) });

/**
 * Flagged questions (ADR 0020 §8): party questions players flagged during play, newest flag first. flagged: any flag;
 * voided: taken out of scoring by flags. Content and the host's right answer included: admins only, and only ever
 * after the question was played. Acting on the host (warn, suspend, ban) is the moderation queue's party_question item.
 */
export const ADMIN_FLAGGED_VIEWS = ["flagged", "voided"] as const;
export const adminFlaggedQuestionsQuerySchema = z.object({
  view: z.enum(ADMIN_FLAGGED_VIEWS).default("flagged"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const adminFlaggedQuestionSchema = z.object({
  id: z.string().uuid(),
  party: z.object({ id: z.string().uuid(), title: z.string(), status: z.string() }),
  host: personSchema,
  idx: z.number().int(),
  status: z.string(),
  format: z.enum(QUESTION_FORMATS),
  /** The question as the host wrote it, answer included (null if its payload doesn't parse). */
  written: partyQuestionSchema.nullable(),
  question: z.string(),
  /** Pick one's options and right answer; empty and -1 for the other formats (read `written`). */
  options: z.array(z.string()),
  correctIndex: z.number().int(),
  explanation: z.string().nullable(),
  /** Flags by reason (wrong_answer, inappropriate, …). */
  flags: z.record(z.number().int()),
  /** The void's tally against its threshold, when flags voided it. */
  voided: z.object({ at: z.string().datetime(), detail: z.unknown() }).nullable(),
  lastFlaggedAt: z.string().datetime(),
  /** Its moderation queue item, when it was voided or flagged inappropriate. */
  moderationItemId: z.string().uuid().nullable(),
});
export type AdminFlaggedQuestion = z.infer<typeof adminFlaggedQuestionSchema>;
export const adminFlaggedQuestionsResponseSchema = z.object({ questions: z.array(adminFlaggedQuestionSchema) });
