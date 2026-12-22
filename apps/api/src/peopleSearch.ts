/** People search (GET /users/search): the query in packages/db, plus whether you can message each one (dmPermission()). */
import { db, dmPermissionBetween, searchPeople, type FoundPerson as FoundRow, type User } from "@contestly/db";
import type { FoundPerson, PeopleSearchFor } from "@contestly/shared";
import { challengeMarks } from "./climb/runChallenges.js";
import { assertCanInviteTo, crewInviteMarks } from "./crews.js";
import { limit } from "./redis.js";

/** One result as the API shows it. */
export async function withMessaging(me: User, rows: FoundRow[]): Promise<FoundPerson[]> {
  return Promise.all(rows.map(async (r) => {
    const permission = await dmPermissionBetween(db, me, r);
    return {
      id: r.id, handle: r.handle, displayName: r.displayName, avatarEmoji: r.avatarEmoji, isVerified: r.isVerified, isBrand: r.isBrand,
      yourPeople: r.yourPeople, relationship: r.relationship, canMessage: permission !== "refused", messageIsRequest: permission === "request",
    };
  }));
}

/**
 * `purpose`: searching to invite to a crew (its id, or null for a crew being made), each result saying where they stand
 * with it; or to challenge, each saying whether you can (and why not).
 */
export async function findPeople(me: User, q: string, limit: number, purpose?: PeopleSearchFor): Promise<FoundPerson[]> {
  if (purpose?.kind === "crew" && purpose.crewId) await assertCanInviteTo(me, purpose.crewId);
  const people = await withMessaging(me, await searchPeople(me, { q, limit }));
  if (!purpose) return people;
  const ids = people.map((p) => p.id);
  if (purpose.kind === "challenge") {
    const marks = await challengeMarks(me, ids);
    return people.map((p) => ({ ...p, challenge: marks.get(p.id) ?? { state: "refused", reason: "cannot_message" } }));
  }
  const marks = await crewInviteMarks(me, purpose.crewId, ids);
  return people.map((p) => ({ ...p, crewInvite: marks.get(p.id) }));
}

/** Share of the per-minute limit past which a user's searching is logged as heavy, once a window. */
const HEAVY_USE_SHARE = 0.75;

/** Counts one search against the user's per-minute limit (429 past it) and logs heavy use once a minute. */
export async function countSearch(userId: string, perMinute: number): Promise<void> {
  const n = await limit("people_search", userId, perMinute, 60);
  if (n === Math.ceil(perMinute * HEAVY_USE_SHARE)) console.warn(`[search] heavy use: user ${userId} made ${n} people searches this minute (limit ${perMinute})`);
}
