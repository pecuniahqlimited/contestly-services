/**
 * The host's team changes a published party's seats or start time (PATCH /parties/:id), while it's open and before
 * the leave lock: once players can't leave, what they joined for can't change under them. Seats never drop below
 * the people already in, stay inside the party's limits, and keep one more seat than a prize split has winners.
 * The start stays inside the usual window. The questions have their own endpoints (partyQuestions.ts).
 */
import { z } from "zod";

export const editPartySchema = z.object({
  maxPlayers: z.number().int().positive().optional(),
  startsAt: z.string().datetime({ offset: true }).optional(),
}).refine((e) => e.maxPlayers !== undefined || e.startsAt !== undefined, { message: "change the seats, the start, or both" });
export type EditPartyInput = z.infer<typeof editPartySchema>;

/** The party's seats and start as they now stand. */
export const partyEditedSchema = z.object({ maxPlayers: z.number().int(), startsAt: z.string().datetime() });
export type PartyEdited = z.infer<typeof partyEditedSchema>;

/**
 * Why an edit is refused. 409 party_not_open (live, over or cancelled); 409 party_starting (inside the leave lock);
 * 422 seats_out_of_range (details { min, max }), seats_below_players (details { players }), split_needs_seats
 * (details { seats }), start_out_of_range (details { minMinutes, maxDays }). 403 host_team_only.
 */
export const PARTY_EDIT_ERRORS = ["party_not_open", "party_starting", "seats_out_of_range", "seats_below_players", "split_needs_seats", "start_out_of_range", "host_team_only"] as const;
export type PartyEditError = (typeof PARTY_EDIT_ERRORS)[number];

/**
 * On `party:events` after an edit: the lobby room reads the party again (its start) and broadcasts the seats
 * (MSG.seats), as it does for a join.
 */
export interface PartyEditedEvent { partyId: string; status: "edited"; seats: { taken: number; max: number } }

/** The party chat's line for an edit, so everyone in it hears; no clock time (each phone shows its own). */
export function partyEditedLine(changed: { seats: number | null; start: boolean }): string {
  if (changed.seats !== null && changed.start) return `The host changed the start time and the seats (now ${changed.seats}).`;
  if (changed.start) return "The host changed the start time.";
  return `The host changed the seats: now ${changed.seats}.`;
}
