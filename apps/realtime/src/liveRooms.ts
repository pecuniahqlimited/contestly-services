/**
 * A party that goes live gets its room even when nobody has it open. Rooms are otherwise created only by a
 * client's join, so a party whose players all had the app closed at the start had no room, no heartbeat, and
 * was refunded by the watchdog about two minutes later as "technical" (found in ops testing, Dec 2026). Every
 * realtime process hears the worker's `live` (the start, and the watchdog's and stall sweep's re-kick) on
 * `party:events`; one that finds no room holding the party's claim creates it. Two processes racing both
 * create: the claim makes one the room and the other a stand-in that holds nobody and closes itself.
 */
import { partyRoomClaimKey, roomClaims } from "./roomClaims.js";

export interface LiveRoomDeps {
  /** Create the party's room on this process (Colyseus's matchMaker.createRoom). */
  createRoom(partyId: string): Promise<unknown>;
}

/** The `party:events` message, as RedisPresence hands it over (parsed) or a raw string. */
export function liveEventPartyId(raw: unknown): string | null {
  let ev: unknown = raw;
  if (typeof raw === "string") {
    try {
      ev = JSON.parse(raw);
    } catch {
      return null; // not an event of ours: nothing to open
    }
  }
  if (!ev || typeof ev !== "object") return null;
  const { partyId, status } = ev as { partyId?: unknown; status?: unknown };
  return status === "live" && typeof partyId === "string" ? partyId : null;
}

/** On a `live` event: open the party's room unless a room (on any process) already holds it. True if it opened one. */
export async function openRoomOnLive(deps: LiveRoomDeps, raw: unknown): Promise<boolean> {
  const partyId = liveEventPartyId(raw);
  if (!partyId) return false;
  if (await roomClaims().held(partyRoomClaimKey(partyId))) return false;
  await deps.createRoom(partyId);
  console.log(`[realtime] party ${partyId} went live with no room open; opened one so the round runs`);
  return true;
}
