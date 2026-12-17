import { describe, expect, it } from "vitest";
import { hostTemplatePatchSchema, occasionLabel, questionKeyText, questionSearchText } from "../src/hostBank.js";
import type { PartyQuestion } from "../src/partyQuestions.js";

const pick: PartyQuestion = { format: "pick_one", question: "Who sang Ye?", options: ["Burna Boy", "Wizkid", "Davido", "Tems"], correctIndex: 0 };

describe("the bank's question key", () => {
  it("is the same for the same question, spaces aside", () => {
    expect(questionKeyText({ ...pick, question: " Who sang Ye? " })).toBe(questionKeyText(pick));
  });
  it("differs when the answer, an option or the explanation differs", () => {
    expect(questionKeyText({ ...pick, correctIndex: 1 })).not.toBe(questionKeyText(pick));
    expect(questionKeyText({ ...pick, options: ["Burna Boy", "Wizkid", "Davido", "Asake"] })).not.toBe(questionKeyText(pick));
    expect(questionKeyText({ ...pick, explanation: "2018" })).not.toBe(questionKeyText(pick));
  });
  it("ignores the order pick all's right answers were marked in", () => {
    const all: PartyQuestion = { format: "pick_all", question: "Which are cities?", options: ["Lagos", "Benue", "Kano", "Ogun"], correctIndexes: [2, 0] };
    expect(questionKeyText({ ...all, correctIndexes: [0, 2] })).toBe(questionKeyText(all));
  });
  it("keeps an order question's order and a match question's pairs", () => {
    const order: PartyQuestion = { format: "order", question: "Oldest first", items: ["a", "b", "c"] };
    expect(questionKeyText({ ...order, items: ["b", "a", "c"] })).not.toBe(questionKeyText(order));
    const match: PartyQuestion = { format: "match", question: "Match", pairs: [{ left: "1", right: "x" }, { left: "2", right: "y" }, { left: "3", right: "z" }] };
    expect(questionKeyText({ ...match, pairs: [{ left: "1", right: "y" }, { left: "2", right: "x" }, { left: "3", right: "z" }] })).not.toBe(questionKeyText(match));
  });
});

describe("the bank's search text", () => {
  it("holds the question, the options and the explanation, lowercased", () => {
    const text = questionSearchText({ ...pick, explanation: "From the album" });
    expect(text).toContain("who sang ye?");
    expect(text).toContain("tems");
    expect(text).toContain("from the album");
  });
});

describe("my templates", () => {
  it("names an occasion in words", () => {
    expect(occasionLabel("game-night")).toBe("Game night");
    expect(occasionLabel("birthday")).toBe("Birthday");
  });
  it("refuses an empty change", () => {
    expect(hostTemplatePatchSchema.safeParse({}).success).toBe(false);
    expect(hostTemplatePatchSchema.safeParse({ name: "Quiz night" }).success).toBe(true);
  });
});
