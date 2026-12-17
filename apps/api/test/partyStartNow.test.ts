import { describe, expect, it } from "vitest";
import { hostLobby } from "../src/partyStartNow.js";

const cfg = { minPlayers: 2, startNowCountdownSeconds: 60, fillPromptMinutes: 5, extendCapMinutes: 15 };
const party = { startsAt: new Date("2026-12-05T18:30:00.000Z"), maxPlayers: 5, startNowAt: null, extendedMinutes: 0 };

describe("the host's lobby", () => {
  it("allows start now once the minimum is seated and the set is playable, and says why not otherwise", () => {
    expect(hostLobby(party, 2, cfg, true).startNow).toEqual({ allowed: true, refusal: null });
    expect(hostLobby(party, 1, cfg, true).startNow).toEqual({ allowed: false, refusal: "not_enough_players" });
    expect(hostLobby(party, 3, cfg, false).startNow).toEqual({ allowed: false, refusal: "unplayable_set" });
  });
  it("prompts at T−5 while seats are empty, and closes changes at the leave lock", () => {
    const l = hostLobby(party, 3, cfg, true);
    expect(l).toMatchObject({ joined: 3, needed: 2, maxPlayers: 5, countdownSeconds: 60, extendMinutes: 10 });
    expect(l.fillPromptAt).toBe("2026-12-05T18:25:00.000Z");
    expect(l.changesCloseAt).toBe("2026-12-05T18:28:00.000Z");
    expect(hostLobby(party, 5, cfg, true).fillPromptAt).toBeNull();
  });
  it("closes changes the moment Start now ran, ahead of the leave lock", () => {
    const started = { ...party, startNowAt: new Date("2026-12-05T18:10:00.000Z"), startsAt: new Date("2026-12-05T18:11:00.000Z") };
    expect(hostLobby(started, 3, cfg, true).changesCloseAt).toBe("2026-12-05T18:09:00.000Z");
    expect(hostLobby({ ...party, startNowAt: new Date("2026-12-05T18:10:00.000Z") }, 3, cfg, true).changesCloseAt).toBe("2026-12-05T18:10:00.000Z");
  });
  it("says how many minutes quick extend can still add, never below zero", () => {
    expect(hostLobby(party, 3, cfg, true).extendLeftMinutes).toBe(15);
    expect(hostLobby({ ...party, extendedMinutes: 12 }, 3, cfg, true).extendLeftMinutes).toBe(3);
    expect(hostLobby({ ...party, extendedMinutes: 20 }, 3, cfg, true).extendLeftMinutes).toBe(0);
  });
});
