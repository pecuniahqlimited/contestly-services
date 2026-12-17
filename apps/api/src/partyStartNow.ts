/**
 * Start now (POST /parties/:id/start-now) and what the host's lobby needs to offer it (GET /parties/:id's hostLobby).
 * The server decides both from one place: who may (the host's team), when (open, with the config's minPlayers seated
 * and a playable set), and the countdown. The row is locked so a leave can't slip under the count. After commit the
 * route moves the start job, tells the room and posts the chat line.
 */
import { db, getPartyConfig, isHostTeam, nudgeRescheduled, parties, seatedCount, setPlayable, systemLine, type Party } from "@contestly/db";
import { FILL_PROMPT_EXTEND_MINUTES, MIN_PARTY_QUESTIONS, type ChatMessage, type HostLobby, type PartyConfig, type StartNowResponse } from "@contestly/shared";
import { eq } from "drizzle-orm";
import { changesCloseAt } from "@contestly/shared/partyLock";
import { httpError } from "./httpError.js";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

export interface StartedNow {
  result: StartNowResponse;
  /** Null on a replay (it's already counting down). */
  line: ChatMessage | null;
  startsAt: Date;
  seats: { taken: number; max: number };
}

/** The chat's line for a start now: no clock time, each phone shows its own. */
export const startNowLine = (seconds: number) =>
  seconds < 60 ? `The host is starting the party in ${seconds} seconds.` : `The host is starting the party in ${Math.round(seconds / 60)} min.`;

export async function startPartyNow(userId: string, partyId: string, now = new Date()): Promise<StartedNow> {
  const cfg = await getPartyConfig();
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(parties).where(eq(parties.id, partyId)).for("update");
    if (!p) throw httpError(404, "not_found");
    if (!(await isHostTeam(p, userId, tx))) throw httpError(403, "host_team_only");
    if (p.status !== "open") throw httpError(409, "party_not_open");
    const joined = await seatedCount(tx, p.id);
    if (joined < cfg.minPlayers) throw httpError(409, "not_enough_players", { joined, needed: cfg.minPlayers });
    if (!(await setPlayable(tx, p))) throw httpError(409, "unplayable_set", { questions: p.questionCount, needed: MIN_PARTY_QUESTIONS });
    const seats = { taken: joined, max: p.maxPlayers };
    const startsAt = new Date(now.getTime() + cfg.startNowCountdownSeconds * SECOND_MS);
    // Already starting at least this soon (a second tap, or a start inside the countdown anyway): never pushed later.
    if (p.startsAt.getTime() <= startsAt.getTime()) {
      return { result: { startsAt: p.startsAt.toISOString(), replayed: true }, line: null, startsAt: p.startsAt, seats };
    }
    // From here the set, the seats and the start are locked (changesLocked); only cancel is left to the host.
    await tx.update(parties).set({ startsAt, startNowAt: now }).where(eq(parties.id, p.id));
    const line = await systemLine(tx, p.id, startNowLine(cfg.startNowCountdownSeconds));
    await nudgeRescheduled(tx, p, startsAt, { minutes: Math.max(1, Math.round(cfg.startNowCountdownSeconds / 60)) });
    return { result: { startsAt: startsAt.toISOString(), replayed: false }, line, startsAt, seats };
  });
}

/** GET /parties/:id's hostLobby: for the host's team while the party is open, else null. */
export async function hostLobbyFor(p: Party, viewerId: string | undefined, joined: number): Promise<HostLobby | null> {
  if (!viewerId || p.status !== "open" || !(await isHostTeam(p, viewerId))) return null;
  const cfg = await getPartyConfig();
  return hostLobby(p, joined, cfg, await setPlayable(db, p));
}

/** Minutes quick extend can still add to this party (ADR 0021). */
export const extendLeftMinutes = (p: Pick<Party, "extendedMinutes">, cfg: Pick<PartyConfig, "extendCapMinutes">) => Math.max(0, cfg.extendCapMinutes - p.extendedMinutes);

/** The lobby's tools, from the party, its seats and the config. Pure, so it's tested on its own. */
export function hostLobby(p: Pick<Party, "startsAt" | "maxPlayers" | "startNowAt" | "extendedMinutes">, joined: number, cfg: Pick<PartyConfig, "minPlayers" | "startNowCountdownSeconds" | "fillPromptMinutes" | "extendCapMinutes">, playable: boolean): HostLobby {
  const refusal = joined < cfg.minPlayers ? "not_enough_players" : !playable ? "unplayable_set" : null;
  return {
    joined, needed: cfg.minPlayers, maxPlayers: p.maxPlayers,
    startNow: { allowed: refusal === null, refusal },
    countdownSeconds: cfg.startNowCountdownSeconds,
    fillPromptAt: joined >= p.maxPlayers ? null : new Date(p.startsAt.getTime() - cfg.fillPromptMinutes * MINUTE_MS).toISOString(),
    changesCloseAt: changesCloseAt(p).toISOString(),
    extendMinutes: FILL_PROMPT_EXTEND_MINUTES,
    extendLeftMinutes: extendLeftMinutes(p, cfg),
  };
}
