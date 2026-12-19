/**
 * The host's team changes a published party's seats or start (PATCH /parties/:id; shared's partyEdit.ts has the
 * rules). The row is locked, so a join can't slip a seat in between the count and the change. After commit: the start
 * job moves with the start, the chat says what changed, and the lobby room reads the party again and shows the seats.
 * A moved start records party_rescheduled for everyone seated, in the same transaction.
 */
import { count, eq } from "drizzle-orm";
import { checkLanes, cleanName, db, getPartyConfig, isHostTeam, nudgeRescheduled, parties, partyPlayers, systemLine } from "@contestly/db";
import { EXTEND_CAP_REACHED, LANES_REQUIRED, MAX_PARTY_LANES, partyLanesMissing, MAX_START_LEAD_DAYS, MIN_START_LEAD_MINUTES, isFreeParty, partyEditedLine, startWindowHolds, type ChatMessage, type EditPartyInput, type PartyEdited } from "@contestly/shared";
import { PARTY_STARTING, changesLocked } from "@contestly/shared/partyLock";
import { httpError } from "./httpError.js";

const MINUTE_MS = 60_000;
import { extendLeftMinutes } from "./partyStartNow.js";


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
    // Inside the leave lock players can't leave, so what they joined for stays as it is; the same once Start now ran.
    if (changesLocked(p, now)) throw httpError(409, PARTY_STARTING);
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
    // Quick extend: later from where the start stands, inside the cap (a chosen time is a reschedule, not capped).
    const left = extendLeftMinutes(p, cfg);
    if (edit.extendMinutes !== undefined && edit.extendMinutes > left) throw httpError(409, EXTEND_CAP_REACHED, { leftMinutes: left });
    const extended = edit.extendMinutes ?? 0;
    const startsAt = edit.startsAt !== undefined ? new Date(edit.startsAt) : extended ? new Date(p.startsAt.getTime() + extended * MINUTE_MS) : null;
    if (startsAt && !startWindowHolds(startsAt, now.getTime())) throw httpError(422, "start_out_of_range", { minMinutes: MIN_START_LEAD_MINUTES, maxDays: MAX_START_LEAD_DAYS });
    const movedStart = startsAt !== null && startsAt.getTime() !== p.startsAt.getTime();
    const changedSeats = seats !== p.maxPlayers;
    const visibility = edit.visibility ?? p.visibility;
    const lanes = edit.lanes !== undefined ? await checkLanes(edit.lanes, { max: MAX_PARTY_LANES, conn: tx }) : p.lanes;
    const laneOther = edit.laneOther === undefined ? p.laneOther : edit.laneOther ? await cleanName("laneOther", edit.laneOther, tx) : null;
    if (partyLanesMissing({ visibility, lanes, laneOther })) throw httpError(422, LANES_REQUIRED);
    const [row] = await tx.update(parties).set({
      maxPlayers: seats, ...(movedStart ? { startsAt } : {}), ...(extended ? { extendedMinutes: p.extendedMinutes + extended } : {}),
      lanes, laneOther, visibility,
    }).where(eq(parties.id, partyId)).returning();
    const line = changedSeats || movedStart ? await systemLine(tx, partyId, partyEditedLine({ seats: changedSeats ? seats : null, start: movedStart, extendedMinutes: extended })) : null;
    if (movedStart) await nudgeRescheduled(tx, row, row.startsAt);
    return { result: { maxPlayers: row.maxPlayers, startsAt: row.startsAt.toISOString(), extendLeftMinutes: extendLeftMinutes(row, cfg), lanes: row.lanes, visibility: row.visibility }, line, seats: { taken: players, max: row.maxPlayers }, startsAt: movedStart ? row.startsAt : null };
  });
}
