/**
 * When the host's team can no longer change an open party (its questions, seats and start; 409 party_starting): inside
 * the leave lock, or once Start now has run. The server decides it here; the app reads the result from the host's
 * lobby (`changesCloseAt`), so this is its own subpath (@contestly/shared/partyLock), out of the app's first download.
 */
import { PARTY_LEAVE_LOCK_SECONDS } from "./partyLeave.js";

export const PARTY_STARTING = "party_starting";

/**
 * Whether the host's team can still change an open party (its questions, seats and start): not inside the leave lock,
 * and not once Start now has run. Cancel isn't a change and is never locked here.
 */
export function changesLocked(p: { startsAt: Date | string; startNowAt?: Date | string | null }, now: Date = new Date()): boolean {
  return now.getTime() >= changesCloseAt(p).getTime();
}

/** When changes close: the leave lock before the start, or the moment Start now ran, whichever came first. */
export function changesCloseAt(p: { startsAt: Date | string; startNowAt?: Date | string | null }): Date {
  const lock = new Date(p.startsAt).getTime() - PARTY_LEAVE_LOCK_SECONDS * 1000;
  return new Date(p.startNowAt ? Math.min(lock, new Date(p.startNowAt).getTime()) : lock);
}
