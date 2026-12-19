/**
 * The host's team changes a published party's seats or start time (PATCH /parties/:id), while it's open and before
 * the leave lock: once players can't leave, what they joined for can't change under them. Seats never drop below
 * the people already in, stay inside the party's limits, and keep one more seat than a prize split has winners.
 * The start stays inside the usual window. The questions have their own endpoints (partyQuestions.ts).
 */
import { z } from "zod";
import { MAX_LANE_OTHER_CHARS, MAX_PARTY_LANES, laneNameSchema } from "./lanes.js";

/** Quick extend's buttons on the host's party page and lobby (ADR 0021); the fill card's Extend is FILL_PROMPT_EXTEND_MINUTES. */
export const QUICK_EXTEND_MINUTES = [2, 5] as const;
/** Every step an extend may take. */
export const EXTEND_STEPS = [2, 5, 10] as const;
/** 409: the party has used its extendCapMinutes; details { leftMinutes }. */
export const EXTEND_CAP_REACHED = "extend_cap_reached";

export const editPartySchema = z.object({
  maxPlayers: z.number().int().positive().optional(),
  /** A reschedule: the start moved to a chosen time (not capped). */
  startsAt: z.string().datetime({ offset: true }).optional(),
  /** Quick extend (ADR 0021): the start moved this much later from where it stands, inside the party config's extendCapMinutes. */
  extendMinutes: z.union([z.literal(EXTEND_STEPS[0]), z.literal(EXTEND_STEPS[1]), z.literal(EXTEND_STEPS[2])]).optional(),
  /** The party's lanes, all of them (0 to 3 offered lanes), with the create rules: a public party needs one or `laneOther`. */
  lanes: z.array(laneNameSchema).max(MAX_PARTY_LANES).optional(),
  /** "Something else"; null clears it. */
  laneOther: z.string().transform((s) => s.trim().replace(/\s+/g, " ")).pipe(z.string().min(1).max(MAX_LANE_OTHER_CHARS)).nullable().optional(),
  /** Public or private. Going public needs a lane or a "Something else" (the party's own, or sent with it). */
  visibility: z.enum(["public", "private"]).optional(),
}).refine((e) => e.maxPlayers !== undefined || e.startsAt !== undefined || e.extendMinutes !== undefined || e.lanes !== undefined || e.laneOther !== undefined || e.visibility !== undefined, { message: "nothing to change" })
  .refine((e) => e.startsAt === undefined || e.extendMinutes === undefined, { message: "move the start or extend it, not both" });
export type EditPartyInput = z.infer<typeof editPartySchema>;

/** The party's seats and start as they now stand, and the minutes quick extend can still add. */
export const partyEditedSchema = z.object({
  maxPlayers: z.number().int(), startsAt: z.string().datetime(), extendLeftMinutes: z.number().int(),
  lanes: z.array(z.string()), visibility: z.enum(["public", "private"]),
});
export type PartyEdited = z.infer<typeof partyEditedSchema>;

/**
 * Why an edit is refused. 409 party_not_open (live, over or cancelled); 409 party_starting (inside the leave lock, or once Start now has run: changesLocked() in ./partyLock);
 * 422 seats_out_of_range (details { min, max }), seats_below_players (details { players }), split_needs_seats
 * (details { seats }), start_out_of_range (details { minMinutes, maxDays }); 409 extend_cap_reached (details { leftMinutes }). 403 host_team_only.
 */
export const PARTY_EDIT_ERRORS = ["party_not_open", "party_starting", "seats_out_of_range", "seats_below_players", "split_needs_seats", "start_out_of_range", "extend_cap_reached", "host_team_only", "lanes_required", "lane_not_offered", "lane_twice", "name_not_allowed"] as const;
export type PartyEditError = (typeof PARTY_EDIT_ERRORS)[number];

/**
 * On `party:events` after an edit: the lobby room reads the party again (its start) and broadcasts the seats
 * (MSG.seats), as it does for a join.
 */
export interface PartyEditedEvent { partyId: string; status: "edited"; seats: { taken: number; max: number } }

/** The party chat's line for an edit, so everyone in it hears; no clock time (each phone shows its own). */
export function partyEditedLine(changed: { seats: number | null; start: boolean; extendedMinutes?: number }): string {
  if (changed.extendedMinutes) return `The host added ${changed.extendedMinutes} min.`;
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
  /** How far the fill card's Extend moves the start. */
  extendMinutes: z.number().int().positive(),
  /** Minutes quick extend and the fill card can still add (the party config's extendCapMinutes, less what's been added). */
  extendLeftMinutes: z.number().int().nonnegative(),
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
