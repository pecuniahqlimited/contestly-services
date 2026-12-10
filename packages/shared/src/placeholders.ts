/**
 * Template placeholders (ADR 0020 as built, migration 0074): the launch templates leave [name], [bride], [groom] and
 * [grandma] for the host to fill in. Its own subpath (`@contestly/shared/placeholders`), not the root, so the app's
 * startup doesn't carry it: only the builder and the API use it.
 */
import { questionTexts, type PartyQuestionInput } from "./partyQuestions.js";

/**
 * A placeholder a template leaves for the host to fill in: a word or a few in square brackets, letters first
 * ([name], [bride], [groom], [grandma]). A party can't be published while one is left.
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
