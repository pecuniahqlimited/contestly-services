/**
 * A party's own questions (ADR 0020): every one written by the host, from scratch or from a template, pick-one at
 * launch. The host gives the question, four options and which one is right; the server keeps them with the party
 * and never sends the right one to a player before the round closes. Kept apart from templates.ts so the root's
 * createPartySchema doesn't pull the templates contract into the app's startup.
 */
import { z } from "zod";
import { hasProfanity } from "./chat.js";

/** Four options, one of them right. */
export const OPTION_COUNT = 4;
export const MAX_QUESTION_CHARS = 200;
export const MAX_OPTION_CHARS = 80;
export const MAX_EXPLANATION_CHARS = 300;
/** A party publishes with at least this many questions, and never holds more. */
export const MIN_PARTY_QUESTIONS = 3;
export const MAX_PARTY_QUESTIONS = 30;

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** One question as the host writes it. The explanation (ⓘ) shows only if the host wrote one. */
export const partyQuestionSchema = z.object({
  question: z.string().trim().min(3).max(MAX_QUESTION_CHARS),
  options: z.array(z.string().trim().min(1).max(MAX_OPTION_CHARS)).length(OPTION_COUNT),
  correctIndex: z.number().int().min(0).max(OPTION_COUNT - 1),
  explanation: z.string().trim().max(MAX_EXPLANATION_CHARS).optional(),
}).refine((q) => q.options.every((o, i) => q.options.findIndex((x) => sameText(x, o)) === i), { message: "the four options must all be different", path: ["options"] });
export type PartyQuestion = z.infer<typeof partyQuestionSchema>;

/** The stored pick-one payload (packages/game's pick_one schema). */
export const partyQuestionPayload = (q: PartyQuestion) => ({ question: q.question, options: [...q.options], correctIndex: q.correctIndex });

/**
 * The checks without a model (ADR 0020 §8): the question, its options and its explanation through the chat
 * profanity word list. True when any of it would be masked in chat.
 */
export const questionTextUnsafe = (q: Pick<PartyQuestion, "question" | "options" | "explanation">) =>
  [q.question, ...q.options, q.explanation ?? ""].some(hasProfanity);

/** Refused with this, and `details.index`: the first question (0-based) whose words the word list caught. */
export const QUESTION_TEXT_UNSAFE = "question_text_unsafe";
/** The first unsafe question's index, or -1. */
export const firstUnsafeQuestion = (qs: Pick<PartyQuestion, "question" | "options" | "explanation">[]) => qs.findIndex(questionTextUnsafe);

/** A template's id (and an occasion's): lowercase letters, digits, _ or -. */
export const templateIdSchema = z.string().trim().regex(/^[a-z0-9_-]{1,40}$/, "lowercase letters, digits, _ or -");

/** POST /parties `template`: which template, in the version the builder showed (it must still exist in that version). */
export const templateRefSchema = z.object({ id: templateIdSchema, version: z.number().int().positive() });
export type TemplateRef = z.infer<typeof templateRefSchema>;

/** A party's question as the host's team sees it (GET /parties/:id/questions): the right answer included. */
export const hostViewQuestionSchema = partyQuestionSchema.innerType().extend({
  id: z.string().uuid(),
  idx: z.number().int(),
  status: z.enum(["pending", "played", "voided"]),
});
export type HostViewQuestion = z.infer<typeof hostViewQuestionSchema>;
export const partyQuestionsResponseSchema = z.object({ questions: z.array(hostViewQuestionSchema) });
/** POST /parties/:id/questions → 201. */
export const partyQuestionCreatedSchema = z.object({ id: z.string().uuid(), idx: z.number().int() });
/** PUT /parties/:id/questions/order: every question's id, in the new play order. */
export const reorderQuestionsSchema = z.object({ ids: z.array(z.string().uuid()).min(MIN_PARTY_QUESTIONS).max(MAX_PARTY_QUESTIONS) });
