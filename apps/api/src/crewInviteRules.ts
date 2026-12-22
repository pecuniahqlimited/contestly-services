/**
 * Who a crew's creator or admin can invite (decided 22 Dec 2026): any signed-up, live person, not only the people
 * they know. One set of rules for the invite itself and for the marks people search puts on its results.
 */
import { and, count, eq, gt, inArray, min, sql } from "drizzle-orm";
import { crewInvites, crewMembers, db, getSocialConfig, isBanned, liveUser, notBlockedWith, users, type Tx, type User } from "@contestly/db";
import { CREW_INVITE_DECLINE_DAYS, type CrewInviteRefusal } from "@contestly/shared";
import { connectedTo } from "./invites.js";

type Conn = Tx | typeof db;
const DAY_MS = 86_400_000;

export type CrewInviteStanding =
  | { state: "member" | "invited"; connected: boolean }
  | { state: "can_invite"; connected: boolean }
  | { state: "refused"; reason: CrewInviteRefusal; connected: boolean };

/** Invites to people the inviter wasn't connected to in the last 24 hours: how many are left, and when the oldest stops counting. */
export async function strangerInvitesLeft(q: Conn, inviterId: string, now = new Date()): Promise<{ left: number; nextInSeconds: number }> {
  const { crewInvitesToStrangersPerDay } = await getSocialConfig();
  const [r] = await q.select({ n: count(), oldest: min(crewInvites.createdAt) }).from(crewInvites)
    .where(and(eq(crewInvites.inviterId, inviterId), eq(crewInvites.connected, false), gt(crewInvites.createdAt, new Date(now.getTime() - DAY_MS))));
  const oldest = r.oldest?.getTime() ?? now.getTime();
  return { left: Math.max(0, crewInvitesToStrangersPerDay - Number(r.n)), nextInSeconds: (oldest + DAY_MS - now.getTime()) / 1000 };
}

/** Where each of these people stands with this crew, for this inviter. `crewId` null: a crew being made, with nobody in it yet. */
export async function crewInviteStandings(q: Conn, crewId: string | null, inviter: Pick<User, "id" | "isSim">, ids: string[], strangersLeft: number): Promise<Map<string, CrewInviteStanding>> {
  if (!ids.length) return new Map();
  const [people, connected, members, invites] = await Promise.all([
    q.select().from(users).where(and(inArray(users.id, ids), liveUser, notBlockedWith(inviter.id, users.id))),
    connectedTo(q, inviter.id, ids),
    crewId ? q.select({ id: crewMembers.userId }).from(crewMembers).where(and(eq(crewMembers.crewId, crewId), inArray(crewMembers.userId, ids))) : [],
    crewId ? q.select({ id: crewInvites.inviteeId, status: crewInvites.status, respondedAt: crewInvites.respondedAt }).from(crewInvites)
      .where(and(eq(crewInvites.crewId, crewId), inArray(crewInvites.inviteeId, ids))) : [],
  ]);
  const person = new Map(people.map((p) => [p.id, p]));
  const isMember = new Set(members.map((m) => m.id));
  const invite = new Map(invites.map((i) => [i.id, i]));
  const declinedSince = Date.now() - CREW_INVITE_DECLINE_DAYS * DAY_MS;

  const refusal = (id: string): CrewInviteRefusal | null => {
    const p = person.get(id);
    if (!p || !canBeInACrew(p, inviter)) return "cannot_invite";
    if (p.crewInvitesFrom === "people" && !connected.has(id)) return "invites_people_only";
    const last = invite.get(id);
    if (last?.status === "dismissed" && last.respondedAt && last.respondedAt.getTime() > declinedSince) return "recently_declined";
    return !connected.has(id) && strangersLeft <= 0 ? "invite_limit" : null;
  };
  return new Map(ids.map((id): [string, CrewInviteStanding] => {
    const known = connected.has(id);
    if (isMember.has(id)) return [id, { state: "member", connected: known }];
    if (invite.get(id)?.status === "pending") return [id, { state: "invited", connected: known }];
    const reason = refusal(id);
    return [id, reason ? { state: "refused", reason, connected: known } : { state: "can_invite", connected: known }];
  }));
}

/** Signed-up people only: no guest, brand or system account, nobody banned, and no sim account for a real person. */
const canBeInACrew = (p: User, inviter: Pick<User, "isSim">) => !p.isGuest && !p.isBrand && !p.isSystem && !isBanned(p) && (!p.isSim || inviter.isSim);

/** One inviter's invites to strangers are counted one request at a time, whichever crews they're for. */
export const lockInviter = (tx: Tx, inviterId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`crew_invites:${inviterId}`}, 0))`);
