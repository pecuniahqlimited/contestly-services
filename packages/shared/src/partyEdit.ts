/**
 * The host's team changes a published party's seats or start time (PATCH /parties/:id), while it's open and before
 * the leave lock: once players can't leave, what they joined for can't change under them. Seats never drop below
 * the people already in, stay inside the party's limits, and keep one more seat than a prize split has winners.
 * The start stays inside the usual window. The questions have their own endpoints (partyQuestions.ts).
 */
import { z } from "zod";
import { PARTY_LEAVE_LOCK_SECONDS } from "./partyLeave.js";

export const editPartySchema = z.object({
  maxPlayers: z.number().int().positive().optional(),
  startsAt: z.string().datetime({ offset: true }).optional(),
}).refine((e) => e.maxPlayers !== undefined || e.startsAt !== undefined, { message: "change the seats, the start, or both" });
export type EditPartyInput = z.infer<typeof editPartySchema>;

/** The party's seats and start as they now stand. */
export const partyEditedSchema = z.object({ maxPlayers: z.number().int(), startsAt: z.string().datetime() });
export type PartyEdited = z.infer<typeof partyEditedSchema>;

/**
 * Why an edit is refused. 409 party_not_open (live, over or cancelled); 409 party_starting (inside the leave lock, or once Start now has run: changesLocked());
 * 422 seats_out_of_range (details { min, max }), seats_below_players (details { players }), split_needs_seats
 * (details { seats }), start_out_of_range (details { minMinutes, maxDays }). 403 host_team_only.
 */
export const PARTY_STARTING = "party_starting";

/**
 * Whether the host's team can still change an open party (its questions, seats and start): not inside the leave lock,
 * and not once Start now has run. Cancel isn't a change and is never locked here. One rule for the server and the app.
 */
export function changesLocked(p: { startsAt: Date | string; startNowAt?: Date | string | null }, now: Date = new Date()): boolean {
  return now.getTime() >= changesCloseAt(p).getTime();
}

/** When changes close: the leave lock before the start, or the moment Start now ran, whichever came first. */
export function changesCloseAt(p: { startsAt: Date | string; startNowAt?: Date | string | null }): Date {
  const lock = new Date(p.startsAt).getTime() - PARTY_LEAVE_LOCK_SECONDS * 1000;
  return new Date(p.startNowAt ? Math.min(lock, new Date(p.startNowAt).getTime()) : lock);
}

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

// ---- start now and the fill prompt (ops fixes, Dec 2026) -------------------------------

/**
 * POST /parties/:id/start-now: the host's team starts an open party early, once it has the config's minPlayers
 * seated (the same count the start check uses; the host never takes a seat) and a playable set. The start moves
 * to now + startNowCountdownSeconds and the start job with it; players hear it (party_rescheduled, starting now)
 * and the lobby counts down. A second tap once it's counting down answers the same start with replayed: true.
 * Refusals: 409 not_enough_players (details { joined, needed }), 409 party_not_open, 409 unplayable_set
 * (details { questions, needed }), 403 host_team_only.
 */
export const START_NOW_ERRORS = ["not_enough_players", "party_not_open", "unplayable_set", "host_team_only"] as const;
export type StartNowError = (typeof START_NOW_ERRORS)[number];
export const startNowResponseSchema = z.object({ startsAt: z.string().datetime(), replayed: z.boolean() });
export type StartNowResponse = z.infer<typeof startNowResponseSchema>;

/**
 * GET /parties/:id's `hostLobby`, for the host's team only (null for everyone else and once it isn't open): what the
 * lobby's Start now button and the fill card need, decided by the server. `startNow.refusal` says why the button is
 * off (not_enough_players: "Needs 2 players to start · 1 in"). `fillPromptAt` is when the card shows (null when every
 * seat is taken); `changesCloseAt` is the leave lock, or the moment Start now ran, after which the questions, seats and start can't change (409 party_starting).
 */
export const hostLobbySchema = z.object({
  joined: z.number().int().nonnegative(),
  needed: z.number().int().positive(),
  maxPlayers: z.number().int().positive(),
  startNow: z.object({ allowed: z.boolean(), refusal: z.enum(["not_enough_players", "unplayable_set"]).nullable() }),
  countdownSeconds: z.number().int().positive(),
  fillPromptAt: z.string().datetime().nullable(),
  changesCloseAt: z.string().datetime(),
  /** How far Extend moves the start. */
  extendMinutes: z.number().int().positive(),
});
export type HostLobby = z.infer<typeof hostLobbySchema>;

/** Extend on the fill card: the start moves this much later (through PATCH, so the reschedule nudge goes out). */
export const FILL_PROMPT_EXTEND_MINUTES = 10;

/**
 * The fill card in the host's lobby: hidden (full, or not time yet), open (T−fillPromptMinutes to the leave lock:
 * Start with N, Extend, Change seats, Cancel), or too_late (inside the lock: start with N and cancel only).
 */
export type FillCardState = "hidden" | "open" | "too_late";
export function fillCardState(l: Pick<HostLobby, "fillPromptAt" | "changesCloseAt">, now: Date = new Date()): FillCardState {
  if (!l.fillPromptAt || now.getTime() < new Date(l.fillPromptAt).getTime()) return "hidden";
  return now.getTime() < new Date(l.changesCloseAt).getTime() ? "open" : "too_late";
}
