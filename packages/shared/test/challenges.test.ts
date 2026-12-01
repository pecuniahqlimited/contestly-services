import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHALLENGE_CONFIG, challengeAnswer, challengeConfigSchema, challengeOutcome, challengeRangeProblem, challengeState, createChallengeSchema,
} from "../src/index.js";

const id = "00000000-0000-4000-8000-000000000001";
const now = new Date("2026-11-30T12:00:00Z");
const expiresAt = new Date(now.getTime() + 60_000);
const later = new Date(now.getTime() + 61_000);

describe("challenge ranges", () => {
  it("the default sits inside its range, and a config with the default outside is refused", () => {
    expect(challengeConfigSchema.parse(DEFAULT_CHALLENGE_CONFIG)).toEqual(DEFAULT_CHALLENGE_CONFIG);
    expect(challengeConfigSchema.safeParse({ inviteExpiryMinutes: { min: 60, max: 120, default: 121 } }).success).toBe(false);
  });
  it("names the expiry outside its range, with the range", () => {
    expect(challengeRangeProblem(60, DEFAULT_CHALLENGE_CONFIG)).toBeNull();
    expect(challengeRangeProblem(2880, DEFAULT_CHALLENGE_CONFIG)).toBeNull();
    expect(challengeRangeProblem(59, DEFAULT_CHALLENGE_CONFIG)).toEqual({ field: "inviteExpiresInMinutes", min: 60, max: 2880 });
    expect(challengeRangeProblem(2881, DEFAULT_CHALLENGE_CONFIG)).toEqual({ field: "inviteExpiresInMinutes", min: 60, max: 2880 });
  });
  it("a body names a run and each invitee once; the expiry is optional", () => {
    expect(createChallengeSchema.safeParse({ runId: id, invitees: [id, id] }).success).toBe(false);
    expect(createChallengeSchema.safeParse({ runId: id, invitees: [] }).success).toBe(false);
    expect(createChallengeSchema.parse({ runId: id, invitees: [id] })).toEqual({ runId: id, invitees: [id] });
  });
});

describe("an invitee's answer", () => {
  const none = { declined: false, expired: false, run: null };
  it("pending until the expiry, then expired; expired too once the worker recorded it", () => {
    expect(challengeAnswer(none, expiresAt, now)).toBe("pending");
    expect(challengeAnswer(none, expiresAt, later)).toBe("expired");
    expect(challengeAnswer({ ...none, expired: true }, expiresAt, now)).toBe("expired");
  });
  it("accepted while their run goes, finished once it ends, even past the expiry", () => {
    expect(challengeAnswer({ ...none, run: { active: true } }, expiresAt, now)).toBe("accepted");
    expect(challengeAnswer({ ...none, run: { active: true } }, expiresAt, later)).toBe("accepted");
    expect(challengeAnswer({ ...none, run: { active: false } }, expiresAt, later)).toBe("finished");
  });
  it("declined stays declined", () => {
    expect(challengeAnswer({ ...none, declined: true }, expiresAt, later)).toBe("declined");
  });
});

describe("the challenge's own state", () => {
  it("pending while anyone may still play or is playing; then finished, declined (everyone said no) or expired", () => {
    expect(challengeState(["pending", "declined"])).toBe("pending");
    expect(challengeState(["accepted", "finished"])).toBe("pending");
    expect(challengeState(["finished", "declined", "expired"])).toBe("finished");
    expect(challengeState(["declined", "declined"])).toBe("declined");
    expect(challengeState(["declined", "expired"])).toBe("expired");
    expect(challengeState([])).toBe("expired");
  });
});

describe("who did better", () => {
  it("more points win; equal points, less total time wins; equal in both ties", () => {
    expect(challengeOutcome({ points: 30, timeMs: 1000 }, { points: 60, timeMs: 9000 })).toBe("invitee");
    expect(challengeOutcome({ points: 60, timeMs: 9000 }, { points: 30, timeMs: 1000 })).toBe("challenger");
    expect(challengeOutcome({ points: 30, timeMs: 5000 }, { points: 30, timeMs: 4000 })).toBe("invitee");
    expect(challengeOutcome({ points: 30, timeMs: 4000 }, { points: 30, timeMs: 5000 })).toBe("challenger");
    expect(challengeOutcome({ points: 0, timeMs: 4000 }, { points: 0, timeMs: 4000 })).toBe("tie");
  });
});
