import { describe, expect, it } from "vitest";
import { firstUnsafeQuestion, partyQuestionFromPayload, partyQuestionPayload, partyQuestionSchema, questionPayloadSchemas, shuffledIndexes, type PartyQuestion } from "../src/index.js";

const order: PartyQuestion = { format: "order", question: "Oldest first", items: ["Eko", "Carter", "Third Mainland"] };
const match: PartyQuestion = { format: "match", question: "Bridge to its year", pairs: [{ left: "Carter", right: "1901" }, { left: "Eko", right: "1975" }, { left: "Third Mainland", right: "1990" }] };
const pickAll: PartyQuestion = { format: "pick_all", question: "Which are in Lagos?", options: ["Ikeja", "Kano", "Lekki", "Jos"], correctIndexes: [2, 0] };

describe("host-written questions", () => {
  it("a question with no format is pick one", () => {
    expect(partyQuestionSchema.parse({ question: "Capital?", options: ["Lagos", "Abuja", "Kano", "Jos"], correctIndex: 1 })).toMatchObject({ format: "pick_one", correctIndex: 1 });
  });

  it("refuses what a format can't grade: no right option, too few items or pairs, the same word twice, a picture", () => {
    expect(partyQuestionSchema.safeParse({ ...pickAll, correctIndexes: [] }).success).toBe(false);
    expect(partyQuestionSchema.safeParse({ ...order, items: ["a", "b"] }).success).toBe(false);
    expect(partyQuestionSchema.safeParse({ ...match, pairs: match.pairs.slice(0, 2) }).success).toBe(false);
    expect(partyQuestionSchema.safeParse({ ...order, items: ["Eko", "eko ", "Carter"] }).success).toBe(false);
    expect(partyQuestionSchema.safeParse({ format: "picture", question: "Who?", options: ["a", "b", "c", "d"], correctIndex: 0 }).success).toBe(false);
  });

  it("stores each format as the game grades it, shuffled for players, and reads back as written", () => {
    for (const q of [order, match, pickAll]) {
      const { format, payload } = partyQuestionPayload(q);
      expect(questionPayloadSchemas[format].safeParse(payload).success).toBe(true);
      const back = partyQuestionFromPayload(format, payload, null);
      expect(back).toEqual(q.format === "pick_all" ? { ...q, correctIndexes: [0, 2] } : q);
    }
    const shown = partyQuestionPayload(order).payload as { items: string[] };
    expect(shown.items).not.toEqual(order.items);
  });

  it("a shuffle never leaves every item where it was", () => {
    for (let n = 2; n <= 6; n++) for (let k = 0; k < 50; k++) expect(shuffledIndexes(n).every((v, i) => v === i)).toBe(false);
  });

  it("the word list reads every word of every format", () => {
    expect(firstUnsafeQuestion([order, { ...match, pairs: [...match.pairs.slice(0, 2), { left: "fuck", right: "x" }] }])).toBe(1);
  });
});
