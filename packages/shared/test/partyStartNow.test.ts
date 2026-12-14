import { describe, expect, it } from "vitest";
import { cancellationOf, fillCardState } from "../src/index.js";
import { changesCloseAt, changesLocked } from "../src/partyLock.js";

const at = (iso: string) => new Date(iso);

describe("the fill card", () => {
  const lobby = { fillPromptAt: "2026-12-05T18:25:00.000Z", changesCloseAt: "2026-12-05T18:28:00.000Z" };
  it("is hidden until T−fillPromptMinutes, and when every seat is taken", () => {
    expect(fillCardState(lobby, at("2026-12-05T18:24:59.000Z"))).toBe("hidden");
    expect(fillCardState({ ...lobby, fillPromptAt: null }, at("2026-12-05T18:27:00.000Z"))).toBe("hidden");
  });
  it("offers every action until the leave lock, then says it's too late to change", () => {
    expect(fillCardState(lobby, at("2026-12-05T18:25:00.000Z"))).toBe("open");
    expect(fillCardState(lobby, at("2026-12-05T18:27:59.000Z"))).toBe("open");
    expect(fillCardState(lobby, at("2026-12-05T18:28:00.000Z"))).toBe("too_late");
  });
});

describe("a party's cancellation", () => {
  it("is null unless cancelled, carries the counts for too few players, and never the host's note", () => {
    const base = { status: "cancelled", cancelledBy: "system" as const, cancelCode: "not_enough_players" as const, cancelCounts: { joined: 1, needed: 2 } };
    expect(cancellationOf({ ...base, status: "open" })).toBeNull();
    expect(cancellationOf(base)).toEqual({ reason: "not_enough_players", by: "system", joined: 1, needed: 2 });
    expect(cancellationOf({ ...base, cancelledBy: "host", cancelCode: "host_cancelled", cancelCounts: null })).toEqual({ reason: "host_cancelled", by: "host", joined: null, needed: null });
    // Cancelled before the reason was kept.
    expect(cancellationOf({ ...base, cancelCode: null, cancelCounts: null }).reason).toBeNull();
  });
});

describe("changes lock", () => {
  const startsAt = "2026-12-05T18:30:00.000Z";
  it("locks inside the leave lock and not before", () => {
    expect(changesLocked({ startsAt }, new Date("2026-12-05T18:27:59.000Z"))).toBe(false);
    expect(changesLocked({ startsAt }, new Date("2026-12-05T18:28:00.000Z"))).toBe(true);
  });
  it("locks from the moment Start now ran, whatever the start", () => {
    const p = { startsAt, startNowAt: "2026-12-05T18:00:00.000Z" };
    expect(changesLocked(p, new Date("2026-12-05T17:59:59.000Z"))).toBe(false);
    expect(changesLocked(p, new Date("2026-12-05T18:00:00.000Z"))).toBe(true);
    expect(changesCloseAt(p).toISOString()).toBe("2026-12-05T18:00:00.000Z");
  });
});
