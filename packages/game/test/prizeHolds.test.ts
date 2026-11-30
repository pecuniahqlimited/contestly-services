import { describe, expect, it } from "vitest";
import { evenShares, holdsPrize, nextPlaced } from "../src/prizeHolds.js";

describe("holdsPrize", () => {
  it("holds a linked winner's prize above the threshold, and only then", () => {
    expect(holdsPrize(["contact"], 1, 0)).toBe(true);
    expect(holdsPrize(["crew", "ip"], 10_000, 10_000)).toBe(false);
    expect(holdsPrize(["crew"], 10_001, 10_000)).toBe(true);
    expect(holdsPrize([], 1_000_000, 0)).toBe(false);
  });
});

describe("nextPlaced", () => {
  const seats = [
    { userId: "first", rank: 1, eligible: true },
    { userId: "second", rank: 2, eligible: true },
    { userId: "banned", rank: 3, eligible: false },
    { userId: "fourth", rank: 4, eligible: true },
    { userId: "unranked", rank: null, eligible: true },
  ];
  it("passes to the best-ranked eligible seat without a prize", () => {
    expect(nextPlaced(seats, new Set(["first", "second"]), new Set(["first"]))).toBe("fourth");
  });
  it("skips the excluded and the paid", () => {
    expect(nextPlaced(seats, new Set(["second"]), new Set(["first"]))).toBe("fourth");
    expect(nextPlaced(seats, new Set(), new Set(["first"]))).toBe("second");
  });
  it("is null when nobody is left", () => {
    expect(nextPlaced(seats, new Set(["first", "second", "fourth"]), new Set())).toBeNull();
  });
});

describe("evenShares", () => {
  it("always sums to the amount, remainder to the first", () => {
    expect(evenShares(1000, 3)).toEqual([334, 333, 333]);
    expect(evenShares(7, 7)).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(evenShares(5, 0)).toEqual([]);
  });
});
