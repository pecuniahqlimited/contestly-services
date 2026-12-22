/**
 * A kind's check when its nudge is due: is it still true for this person? "withdraw" when the thing it was
 * about is gone (the party was cancelled, they left it), a skip reason when it's simply not needed now, null to
 * go on. A kind without a check always goes on.
 */
import { and, count, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { ChatLineData, NudgeData, NudgeKind, NudgeSkipReason } from "@contestly/shared";
import { db } from "../client.js";
import { roleIn } from "../brands/team.js";
import { nudgeHiddenReason } from "../safety/people.js";
import { chatMembers, chatMessages, crewInvites, crewMembers, crews, parties, partyPlayers, type NudgeRow, type Party } from "../schema.js";

export interface CheckDeps {
  /** Connected to the party's room right now (the realtime process keeps partyHereKey). */
  inPartyRoom(partyId: string, userId: string): Promise<boolean>;
  /** Has this chat thread open on screen right now (the realtime process keeps threadWatchKey). */
  watchingThread(threadId: string, personId: string): Promise<boolean>;
  now?(): Date;
}
type Verdict = "withdraw" | NudgeSkipReason | null;
type Check = (row: NudgeRow, deps: CheckDeps) => Promise<Verdict>;
const MINUTE_MS = 60_000;
/** Read this recently, they're still in the thread as far as a push goes. */
const JUST_READ_MS = 30_000;

const partyOf = async (id: string): Promise<Party | undefined> => (await db.select().from(parties).where(eq(parties.id, id)))[0];
const seated = async (partyId: string, userId: string) =>
  (await db.select({ u: partyPlayers.userId }).from(partyPlayers).where(and(eq(partyPlayers.partyId, partyId), eq(partyPlayers.userId, userId)))).length > 0;
const dataOf = <K extends NudgeKind>(row: NudgeRow) => row.data as NudgeData[K];

/** Seated in, or hosting, an open party starting within the hour (other than this one). */
async function hasPartySoon(userId: string, exceptPartyId: string, now = new Date()): Promise<boolean> {
  const soon = new Date(now.getTime() + 60 * 60_000);
  const [row] = await db.select({ id: parties.id }).from(parties)
    .where(and(
      eq(parties.status, "open"), gt(parties.startsAt, now), lte(parties.startsAt, soon), sql`${parties.id} <> ${exceptPartyId}`,
      or(eq(parties.createdByUserId, userId), sql`exists (select 1 from ${partyPlayers} pp where pp.party_id = ${parties.id} and pp.user_id = ${userId})`),
    )).limit(1);
  return !!row;
}

/** The party must still be open (a cancel withdraws it). */
const whileOpen: Check = async (row) => ((await partyOf(dataOf<"people_joined">(row).partyId))?.status === "open" ? null : "withdraw");

/**
 * A chat line still worth a push to this person: the line it quotes is still there and from someone they hear from,
 * they aren't in the thread now (open on screen, or read in the last 30 seconds), and something is still unread.
 * `inboxId` is whose side of the thread they read: their own, or the brand's they're on the team of (where a
 * teammate's reading is no sign this person is there, so only the thread being open on their screen counts).
 */
async function chatLineVerdict(row: NudgeRow, deps: CheckDeps, inboxId: string): Promise<Verdict> {
  const d = row.data as ChatLineData;
  const lines = await db.select({ id: chatMessages.id, authorId: chatMessages.userId, hiddenAt: chatMessages.hiddenAt, createdAt: chatMessages.createdAt })
    .from(chatMessages).where(inArray(chatMessages.id, [d.messageId, d.lastMessageId]));
  const quoted = lines.find((l) => l.id === d.messageId);
  const last = lines.find((l) => l.id === d.lastMessageId);
  if (!quoted?.authorId || quoted.hiddenAt || !last) return "withdraw";
  const hidden = await nudgeHiddenReason(db, row.userId, [quoted.authorId]);
  if (hidden) return hidden;
  if (await deps.watchingThread(d.threadId, row.userId)) return "not_needed";
  const [side] = await db.select({ state: chatMembers.state, readAt: chatMembers.lastReadAt }).from(chatMembers)
    .where(and(eq(chatMembers.threadId, d.threadId), eq(chatMembers.userId, inboxId)));
  if (!side || side.state === "declined") return "withdraw";
  const justRead = inboxId === row.userId && (deps.now?.() ?? new Date()).getTime() - side.readAt.getTime() < JUST_READ_MS;
  return justRead || side.readAt >= last.createdAt ? "not_needed" : null;
}

export const nudgeChecks: Partial<Record<NudgeKind, Check>> = {
  /** Still open, still theirs (seated or hosting), and they aren't in the room already. */
  party_starting: async (row, deps) => {
    const { partyId } = dataOf<"party_starting">(row);
    const p = await partyOf(partyId);
    if (!p || p.status !== "open") return "withdraw";
    // Made for a start the host has since moved (PATCH /parties/:id): the new start gets its own.
    if (row.dueAt.getTime() !== p.startsAt.getTime() - dataOf<"party_starting">(row).minutes * MINUTE_MS) return "withdraw";
    if (p.createdByUserId !== row.userId && !(await seated(partyId, row.userId))) return "withdraw";
    return (await deps.inPartyRoom(partyId, row.userId)) ? "not_needed" : null;
  },
  /** Still live, still seated, and not in the room. A party that ended in the meantime: not needed. */
  party_live: async (row, deps) => {
    const { partyId } = dataOf<"party_live">(row);
    const p = await partyOf(partyId);
    if (!p || p.status === "cancelled") return "withdraw";
    if (p.status !== "live") return "not_needed";
    if (!(await seated(partyId, row.userId))) return "withdraw";
    return (await deps.inPartyRoom(partyId, row.userId)) ? "not_needed" : null;
  },
  /** Still open, still seated, and the start hasn't moved again since (the newer one has its own). */
  party_rescheduled: async (row) => {
    const d = dataOf<"party_rescheduled">(row);
    const p = await partyOf(d.partyId);
    if (!p || p.status !== "open" || p.startsAt.toISOString() !== d.startsAt) return "withdraw";
    return (await seated(d.partyId, row.userId)) ? null : "withdraw";
  },
  /** Still open, same start, and seats still empty: a party that filled meanwhile doesn't need it. */
  party_fill_prompt: async (row) => {
    const d = dataOf<"party_fill_prompt">(row);
    const p = await partyOf(d.partyId);
    if (!p || p.status !== "open") return "withdraw";
    const [{ n }] = await db.select({ n: count() }).from(partyPlayers).where(eq(partyPlayers.partyId, d.partyId));
    return Number(n) >= p.maxPlayers ? "not_needed" : null;
  },
  dm_message: async (row, deps) => {
    const { brand } = dataOf<"dm_message">(row);
    if (brand && !(await roleIn(db, brand.id, row.userId))) return "withdraw";
    return chatLineVerdict(row, deps, brand?.id ?? row.userId);
  },
  /** Still in the crew with its alerts on. */
  crew_message: async (row, deps) => {
    const [m] = await db.select({ alerts: crewMembers.alerts }).from(crewMembers)
      .where(and(eq(crewMembers.crewId, dataOf<"crew_message">(row).crewId), eq(crewMembers.userId, row.userId)));
    return m?.alerts ? chatLineVerdict(row, deps, row.userId) : "withdraw";
  },
  /** Still waiting for their answer, and the crew still there. */
  crew_invite: async (row) => {
    const [waiting] = await db.select({ id: crews.id }).from(crewInvites).innerJoin(crews, and(eq(crews.id, crewInvites.crewId), isNull(crews.archivedAt)))
      .where(and(eq(crewInvites.crewId, dataOf<"crew_invite">(row).crewId), eq(crewInvites.inviteeId, row.userId), eq(crewInvites.status, "pending")));
    return waiting ? null : "withdraw";
  },
  people_joined: whileOpen,
  corner_party: whileOpen,
  /** Still open, they haven't joined it, and they don't have another party within the hour. */
  party_filling: async (row) => {
    const { partyId } = dataOf<"party_filling">(row);
    const p = await partyOf(partyId);
    if (!p || p.status !== "open") return "withdraw";
    if (await seated(partyId, row.userId)) return "not_needed";
    return (await hasPartySoon(row.userId, partyId)) ? "not_needed" : null;
  },
};
