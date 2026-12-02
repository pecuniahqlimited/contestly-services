/**
 * A party that goes live with nobody connected still gets its room (liveRooms.ts): found in ops testing, where a
 * party whose players all had the app closed at the start was refunded as "technical" two minutes later.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { liveEventPartyId, openRoomOnLive } from "../src/liveRooms.js";
import { memoryClaims, partyRoomClaimKey, roomClaims, useRoomClaims } from "../src/roomClaims.js";

const PARTY = "8b1f3c2e-0000-4000-8000-000000000001";

beforeEach(() => {
  useRoomClaims(memoryClaims());
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("liveEventPartyId", () => {
  it("reads a live event, parsed (RedisPresence) or as a string", () => {
    expect(liveEventPartyId({ partyId: PARTY, status: "live" })).toBe(PARTY);
    expect(liveEventPartyId(JSON.stringify({ partyId: PARTY, status: "live" }))).toBe(PARTY);
  });
  it("ignores every other event and anything that isn't one", () => {
    for (const status of ["cancelled", "player_joined", "player_left", "edited"]) expect(liveEventPartyId({ partyId: PARTY, status })).toBeNull();
    expect(liveEventPartyId("not json")).toBeNull();
    expect(liveEventPartyId(null)).toBeNull();
    expect(liveEventPartyId({ status: "live" })).toBeNull();
  });
});

describe("openRoomOnLive", () => {
  it("opens the room for a live party nobody has open", async () => {
    const createRoom = vi.fn(async () => undefined);
    expect(await openRoomOnLive({ createRoom }, { partyId: PARTY, status: "live" })).toBe(true);
    expect(createRoom).toHaveBeenCalledWith(PARTY);
  });

  it("leaves it alone when a room on any process already holds the party (a player is in the lobby, or the re-kick)", async () => {
    await roomClaims().claim(partyRoomClaimKey(PARTY), "room-on-another-process", 60_000);
    const createRoom = vi.fn(async () => undefined);
    expect(await openRoomOnLive({ createRoom }, { partyId: PARTY, status: "live" })).toBe(false);
    expect(createRoom).not.toHaveBeenCalled();
  });

  it("does nothing for other events", async () => {
    const createRoom = vi.fn(async () => undefined);
    expect(await openRoomOnLive({ createRoom }, { partyId: PARTY, status: "cancelled" })).toBe(false);
    expect(createRoom).not.toHaveBeenCalled();
  });

  it("a failed create reaches the caller (index.ts logs it; the watchdog's re-kick publishes live again)", async () => {
    await expect(openRoomOnLive({ createRoom: async () => { throw new Error("no process"); } }, { partyId: PARTY, status: "live" })).rejects.toThrow("no process");
  });
});
