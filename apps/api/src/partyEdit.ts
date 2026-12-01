/**
 * The host's team changes a published party's seats or start (PATCH /parties/:id; shared's partyEdit.ts has the
 * rules). The row is locked, so a join can't slip a seat in between the count and the change. After commit: the start
 * job moves with the start, the chat says what changed, and the lobby room reads the party again and shows the seats.
 * A moved start records party_rescheduled for everyone seated, in the same transaction.
 */
import { count, eq } from "drizzle-orm";
import { db, getPartyConfig, isHostTeam, nudgeRescheduled, parties, partyPlayers, systemLine } from "@contestly/db";
import { MAX_START_LEAD_DAYS, MIN_START_LEAD_MINUTES, PARTY_LEAVE_LOCK_SECONDS, isFreeParty, partyEditedLine, startWindowHolds, type ChatMessage, type EditPartyInput, type PartyEdited } from "@contestly/shared";
import { httpError } from "./httpError.js";

const SECOND_MS = 1000;

export interface EditedParty {
  result: PartyEdited;
  /** What the chat says; null when nothing actually changed. */
  line: ChatMessage | null;
  seats: { taken: number; max: number };
  /** The start moved: its job moves with it. */
  startsAt: Date | null;
}

export async function editParty(userId: string, partyId: string, edit: EditPartyInput, now = new Date()): Promise<EditedParty> {
  const cfg = await getPartyConfig();
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(parties).where(eq(parties.id, partyId)).for("update");
    if (!p) throw httpError(404, "not_found");
    if (!(await isHostTeam(p, userId, tx))) throw httpError(403, "host_team_only");
    if (p.status !== "open") throw httpError(409, "party_not_open");
    // Inside the leave lock players can't leave, so what they joined for stays as it is.
    if (p.startsAt.getTime() - now.getTime() <= PARTY_LEAVE_LOCK_SECONDS * SECOND_MS) throw httpError(409, "party_starting");
    const [{ n }] = await tx.select({ n: count() }).from(partyPlayers).where(eq(partyPlayers.partyId, partyId));
    const players = Number(n);
    const seats = edit.maxPlayers ?? p.maxPlayers;
    if (edit.maxPlayers !== undefined) {
      // The party's own copy of the limits it was made under; the current ones for a party from before the copy.
      const limits = p.limits ?? cfg.limits;
      if (seats < limits.seatsMin || seats > limits.seatsMax) throw httpError(422, "seats_out_of_range", { min: limits.seatsMin, max: limits.seatsMax });
      if (seats < players) throw httpError(422, "seats_below_players", { players });
      // A prize split needs one more seat than it has winners (seatsNeededFor); a free party has nothing to split.
      const needed = p.split.length + 1;
      if (!isFreeParty(p) && seats < needed) throw httpError(422, "split_needs_seats", { seats: needed });
    }
    const startsAt = edit.startsAt !== undefined ? new Date(edit.startsAt) : null;
    if (startsAt && !startWindowHolds(startsAt, now.getTime())) throw httpError(422, "start_out_of_range", { minMinutes: MIN_START_LEAD_MINUTES, maxDays: MAX_START_LEAD_DAYS });
    const movedStart = startsAt !== null && startsAt.getTime() !== p.startsAt.getTime();
    const changedSeats = seats !== p.maxPlayers;
    const [row] = await tx.update(parties).set({ maxPlayers: seats, ...(movedStart ? { startsAt } : {}) }).where(eq(parties.id, partyId)).returning();
    const line = changedSeats || movedStart ? await systemLine(tx, partyId, partyEditedLine({ seats: changedSeats ? seats : null, start: movedStart })) : null;
    if (movedStart) await nudgeRescheduled(tx, row, row.startsAt);
    return { result: { maxPlayers: row.maxPlayers, startsAt: row.startsAt.toISOString() }, line, seats: { taken: players, max: row.maxPlayers }, startsAt: movedStart ? row.startsAt : null };
  });
}
