import { describe, expect, it } from "vitest";
import { DEFAULT_LANES_CONFIG, LAUNCH_LANES, canonicalLane, createPartySchema, lanesConfigSchema, offeredLanes, partyLanesMissing, pickLanes } from "../src/index.js";

describe("the lanes config", () => {
  it("starts as the launch list, all offered, in order", () => {
    expect(DEFAULT_LANES_CONFIG.version).toBe(0);
    expect(offeredLanes(DEFAULT_LANES_CONFIG)).toEqual([...LAUNCH_LANES]);
    expect(LAUNCH_LANES).toHaveLength(15);
  });
  it("a retired lane stays in the list but isn't offered", () => {
    const cfg = lanesConfigSchema.parse({ version: 1, lanes: [{ name: "Football", offered: false }, { name: "Maths", offered: true }] });
    expect(offeredLanes(cfg)).toEqual(["Maths"]);
  });
  it("names are tidied; none twice (any case); at least one offered", () => {
    expect(lanesConfigSchema.parse({ version: 1, lanes: [{ name: "  Hip   hop ", offered: true }] }).lanes[0].name).toBe("Hip hop");
    expect(lanesConfigSchema.safeParse({ version: 1, lanes: [{ name: "Maths", offered: true }, { name: "maths", offered: false }] }).success).toBe(false);
    expect(lanesConfigSchema.safeParse({ version: 1, lanes: [{ name: "Maths", offered: false }] }).success).toBe(false);
    expect(lanesConfigSchema.safeParse({ version: 1, lanes: [] }).success).toBe(false);
  });
});

describe("picking lanes", () => {
  const offered = ["Football", "Hip hop", "Maths"];
  it("spells a pick as the list does", () => {
    expect(canonicalLane(" hip  HOP", offered)).toBe("Hip hop");
    expect(canonicalLane("Knitting", offered)).toBeNull();
  });
  it("offered only, none twice, at most max", () => {
    expect(pickLanes(["football", "Maths"], offered, 3)).toEqual({ lanes: ["Football", "Maths"] });
    expect(pickLanes(["Knitting"], offered)).toEqual({ problem: "lane_not_offered", lane: "Knitting" });
    expect(pickLanes(["Maths", "maths"], offered)).toEqual({ problem: "lane_twice", lane: "Maths" });
    expect(pickLanes(offered, offered, 2)).toEqual({ problem: "too_many_lanes", max: 2 });
    expect(pickLanes([], offered)).toEqual({ lanes: [] });
  });
});

describe("a party's lanes", () => {
  const body = { title: "Quiz night", questions: Array.from({ length: 3 }, (_, i) => ({ question: `Question ${i + 1}?`, options: ["a", "b", "c", "d"], correctIndex: 0 })), funding: "pooled", entryKobo: 0, maxPlayers: 6, split: "winner" };
  it("0 to 3 lanes, and a 'Something else' of up to 40 characters", () => {
    expect(createPartySchema.safeParse({ ...body }).success).toBe(true);
    expect(createPartySchema.parse({ ...body }).lanes).toEqual([]);
    expect(createPartySchema.safeParse({ ...body, lanes: ["a", "b", "c", "d"] }).success).toBe(false);
    expect(createPartySchema.parse({ ...body, laneOther: "  Owambe   gist " }).laneOther).toBe("Owambe gist");
    expect(createPartySchema.safeParse({ ...body, laneOther: "x".repeat(41) }).success).toBe(false);
  });
  it("a public party needs a lane or a 'Something else'; a private one may have neither", () => {
    expect(partyLanesMissing({ visibility: "public", lanes: [] })).toBe(true);
    expect(partyLanesMissing({ visibility: "public", lanes: [], laneOther: "Owambe" })).toBe(false);
    expect(partyLanesMissing({ visibility: "public", lanes: ["Maths"] })).toBe(false);
    expect(partyLanesMissing({ visibility: "private", lanes: [] })).toBe(false);
  });
});
