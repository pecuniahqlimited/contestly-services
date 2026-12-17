/**
 * A host's question bank and own templates (ADR 0021): private to the host (a person, or a brand's account, which its
 * team reads with `parties.host`), never in a player or public view. Its own subpath (@contestly/shared/hostBank), so
 * only the builder's chunk carries it, not the app's first download.
 */
import { z } from "zod";
import { MAX_PARTY_QUESTIONS, hostQuestionSchemas, partyQuestionSchema, templateIdSchema, type PartyQuestion } from "./partyQuestions.js";
import { HOST_WRITTEN_FORMATS } from "./partyQuestions.js";

// ---- the bank ---------------------------------------------------------------------------

export const QUESTION_BANK_PAGE = 20;
export const QUESTION_BANK_MAX_PAGE = 50;

/** GET /me/question-bank: search the question and answer text, filter by format and by party, paged by offset. */
export const questionBankQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  format: z.enum(HOST_WRITTEN_FORMATS).optional(),
  partyId: z.string().uuid().optional(),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(QUESTION_BANK_MAX_PAGE).default(QUESTION_BANK_PAGE),
});
export type QuestionBankQuery = z.infer<typeof questionBankQuerySchema>;

/** A party a bank question was in: its name and start. */
export const bankPartySchema = z.object({ id: z.string().uuid(), title: z.string(), startsAt: z.string() });
export type BankParty = z.infer<typeof bankPartySchema>;

/** The written question, answer included (the host's own). */
const writtenQuestionSchema = z.discriminatedUnion("format", [hostQuestionSchemas.pick_one, hostQuestionSchemas.pick_all, hostQuestionSchemas.order, hostQuestionSchemas.match]);

export const bankEntrySchema = z.object({
  id: z.string().uuid(),
  question: writtenQuestionSchema,
  /** How many parties it's in, and the latest start among them ("used 3× · last 12 Dec"). */
  uses: z.number().int(),
  lastUsedAt: z.string().nullable(),
  /** The parties it's in, latest first (at most BANK_ENTRY_PARTIES). */
  parties: z.array(bankPartySchema),
});
export type BankEntry = z.infer<typeof bankEntrySchema>;
export const BANK_ENTRY_PARTIES = 5;

export const questionBankResponseSchema = z.object({
  entries: z.array(bankEntrySchema),
  /** The next page's offset, or null at the end. */
  nextOffset: z.number().int().nullable(),
  /** Parties with questions in the bank, latest first: the filter's choices. */
  parties: z.array(bankPartySchema),
});
export type QuestionBankResponse = z.infer<typeof questionBankResponseSchema>;

/** The written question's identity: the same question in two parties is one bank entry. Stable key order. */
export function questionKeyText(q: PartyQuestion): string {
  const base = { format: q.format, question: q.question.trim(), explanation: q.explanation?.trim() || null };
  switch (q.format) {
    case "pick_one": return JSON.stringify({ ...base, options: q.options.map((o) => o.trim()), correctIndex: q.correctIndex });
    case "pick_all": return JSON.stringify({ ...base, options: q.options.map((o) => o.trim()), correctIndexes: [...q.correctIndexes].sort((a, b) => a - b) });
    case "order": return JSON.stringify({ ...base, items: q.items.map((i) => i.trim()) });
    case "match": return JSON.stringify({ ...base, pairs: q.pairs.map((p) => [p.left.trim(), p.right.trim()]) });
  }
}

/** What a bank search reads: the question, its options or items, and its explanation, lowercased. */
export function questionSearchText(q: PartyQuestion): string {
  const parts = [q.question, q.explanation ?? ""];
  if (q.format === "pick_one" || q.format === "pick_all") parts.push(...q.options);
  if (q.format === "order") parts.push(...q.items);
  if (q.format === "match") parts.push(...q.pairs.flatMap((p) => [p.left, p.right]));
  return parts.join(" ").toLowerCase();
}

// ---- my templates ------------------------------------------------------------------------

/** 409 past the party config's hostTemplatesMax; details { max }. */
export const TEMPLATE_CAP_REACHED = "template_cap_reached";
/** 422: the occasion isn't one of Contestly's current templates'. */
export const OCCASION_UNKNOWN = "occasion_unknown";

const MIN_SECONDS = 5;
const MAX_SECONDS = 60;

export const hostTemplateBodySchema = z.object({
  name: z.string().trim().min(2).max(40),
  occasion: templateIdSchema,
  cover: z.object({ color: z.string().regex(/^#[0-9a-fA-F]{6}$/), emoji: z.string().min(1).max(8) }),
  secondsPerQuestion: z.number().int().min(MIN_SECONDS).max(MAX_SECONDS),
  questions: z.array(partyQuestionSchema).min(1).max(MAX_PARTY_QUESTIONS),
});
export type HostTemplateBody = z.infer<typeof hostTemplateBodySchema>;
/** PATCH /me/templates/:id: any of them (a rename is just the name). */
export const hostTemplatePatchSchema = hostTemplateBodySchema.partial().refine((p) => Object.keys(p).length > 0, { message: "change something" });
/** POST /me/templates/from-party/:partyId: the party's set, cover and pace, under this name and occasion. */
export const hostTemplateFromPartySchema = z.object({ name: z.string().trim().min(2).max(40), occasion: templateIdSchema });

export const hostTemplateSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  occasion: z.string(),
  cover: z.object({ color: z.string(), emoji: z.string() }),
  secondsPerQuestion: z.number().int(),
  questions: z.array(writtenQuestionSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HostTemplate = z.infer<typeof hostTemplateSchema>;

/** An occasion a template can be saved under: Contestly's own templates' occasions. */
export const occasionSchema = z.object({ id: z.string(), label: z.string() });
export type Occasion = z.infer<typeof occasionSchema>;

/** GET /me/templates: the host's own, newest change first, how many they may keep, and the occasions to pick from. */
export const hostTemplatesResponseSchema = z.object({ templates: z.array(hostTemplateSchema), max: z.number().int(), occasions: z.array(occasionSchema) });
export type HostTemplatesResponse = z.infer<typeof hostTemplatesResponseSchema>;

/** An occasion id as words: "game-night" → "Game night". */
export const occasionLabel = (id: string) => {
  const words = id.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
