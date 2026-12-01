/** Question formats: one source of truth for the game rules and the app. Hosts write pick one only at launch (ADR 0020 §12). */
export const QUESTION_FORMATS = ["pick_one", "pick_all", "order", "match", "picture"] as const;
export type QuestionFormat = (typeof QUESTION_FORMATS)[number];
