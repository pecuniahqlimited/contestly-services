import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOST_WRITTEN_RULES, DEFAULT_PARTY_TEMPLATES, SAMPLE_PARTY_TEMPLATES, checkPrizeCaps, firstUnsafeQuestion, hasProfanity, kobo, partyQuestionPayload,
  partyQuestionSchema, partyTemplatesConfigSchema, templatePrefill, templateProblems, type PartyQuestion,
} from "../src/index.js";
import { firstPlaceholderLeft, placeholdersIn } from "../src/placeholders.js";

const q: PartyQuestion = { question: "Where did Tolu and Femi first meet?", options: ["At church", "At school", "At work", "Online"], correctIndex: 2 };

describe("party templates", () => {
  it("start with none, and the samples parse", () => {
    expect(DEFAULT_PARTY_TEMPLATES.templates).toEqual([]);
    const cfg = partyTemplatesConfigSchema.parse({ ...DEFAULT_PARTY_TEMPLATES, templates: SAMPLE_PARTY_TEMPLATES });
    expect(cfg.templates.every((t) => t.sample)).toBe(true);
  });

  it("refuse a template id used twice", () => {
    const t = SAMPLE_PARTY_TEMPLATES[0];
    expect(partyTemplatesConfigSchema.safeParse({ ...DEFAULT_PARTY_TEMPLATES, templates: [t, t] }).success).toBe(false);
  });

  it("take no options or four", () => {
    const t = SAMPLE_PARTY_TEMPLATES[0];
    const bad = { ...t, questions: [{ question: "Which one?", options: ["a", "b"] }] };
    expect(partyTemplatesConfigSchema.safeParse({ ...DEFAULT_PARTY_TEMPLATES, templates: [bad] }).success).toBe(false);
  });

  it("prefill only the pace, the cover and the lanes", () => {
    const t = SAMPLE_PARTY_TEMPLATES[2];
    expect(templatePrefill(t)).toEqual({ secondsPerQuestion: t.secondsPerQuestion, coverColor: t.cover.color, coverEmoji: t.cover.emoji, lanes: ["General knowledge"] });
  });

  it("warn the admin about too few questions, filtered words and repeated options", () => {
    const t = { ...SAMPLE_PARTY_TEMPLATES[0], questions: [{ question: "What the shit?", options: [] }, { question: "Which?", options: ["a", "A", "b", "c"] }] };
    expect(templateProblems(t, hasProfanity)).toHaveLength(3);
    expect(templateProblems(SAMPLE_PARTY_TEMPLATES[0], hasProfanity)).toEqual([]);
  });
});

describe("placeholders", () => {
  it("are words in square brackets, letters first", () => {
    expect(placeholdersIn("Where did [bride] and [groom] meet? Ask [Grandma's sister]")).toEqual(["[bride]", "[groom]", "[Grandma's sister]"]);
    expect(placeholdersIn("Pick one: [1] or [ ] or []")).toEqual([]);
    expect(placeholdersIn("No brackets here")).toEqual([]);
  });

  it("name the first question still holding one, in its question, options or explanation", () => {
    expect(firstPlaceholderLeft([q, q])).toBeNull();
    expect(firstPlaceholderLeft([q, { ...q, question: "What is [name]'s go-to order?" }])).toEqual({ index: 1, placeholder: "[name]" });
    expect(firstPlaceholderLeft([{ ...q, options: ["[groom]", "b", "c", "d"] }])).toEqual({ index: 0, placeholder: "[groom]" });
    expect(firstPlaceholderLeft([q, q, { ...q, explanation: "Ask [grandma]" }])).toEqual({ index: 2, placeholder: "[grandma]" });
    expect(firstPlaceholderLeft([{ format: "match", question: "Match them", pairs: [{ left: "[name]", right: "x" }, { left: "a", right: "y" }] } as PartyQuestion])).toEqual({ index: 0, placeholder: "[name]" });
  });
});

describe("a party's questions", () => {
  it("need four different options and one right one", () => {
    expect(partyQuestionSchema.safeParse(q).success).toBe(true);
    expect(partyQuestionSchema.safeParse({ ...q, options: ["a", "A", "b", "c"] }).success).toBe(false);
    expect(partyQuestionSchema.safeParse({ ...q, correctIndex: 4 }).success).toBe(false);
  });

  it("store as pick-one with the host's right answer", () => {
    expect(partyQuestionPayload(q)).toEqual({ format: "pick_one", payload: { question: q.question, options: q.options, correctIndex: 2 } });
  });

  it("go through the chat word list, naming the first question it catches", () => {
    expect(firstUnsafeQuestion([q, q])).toBe(-1);
    expect(firstUnsafeQuestion([q, { ...q, options: ["a", "b", "shit", "d"] }, { ...q, explanation: "bastard" }])).toBe(1);
  });
});

describe("prize caps by host type", () => {
  const caps = DEFAULT_HOST_WRITTEN_RULES.capsByHost.person;
  const host = { funding: "host" as const, entryKobo: 0, hostPoolKobo: kobo(10_000), prizeKind: "cash" as const, maxPlayers: 10 };
  it("pass a prize inside them", () => expect(checkPrizeCaps(host, caps)).toEqual([]));
  it("refuse a cash prize over the cap, and never goods", () => {
    expect(checkPrizeCaps({ ...host, hostPoolKobo: caps.maxHostPrizeKobo + 100 }, caps)).toContain("curate_prize_above_cap");
    expect(checkPrizeCaps({ ...host, hostPoolKobo: 0, prizeKind: "product" }, caps)).toEqual([]);
  });
});
