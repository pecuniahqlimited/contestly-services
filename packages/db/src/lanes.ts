/**
 * Lanes on the server (19 Dec 2026): the one place new picks are checked against the admin's lanes config. A party's
 * lanes, a person's lanes and a corner's or brand's lane all come through here; a retired lane already picked stays.
 */
import { LANES_REQUIRED, MAX_PARTY_LANES, offeredLanes, partyLanesMissing, pickLanes, type LanePickProblem } from "@contestly/shared";
import type { db, Tx } from "./client.js";
import { getLanesConfig } from "./config.js";
import { cleanName } from "./safety/names.js";

type Conn = Tx | typeof db;

const refuse = (p: LanePickProblem): never => {
  const { problem, ...details } = p;
  throw Object.assign(new Error(problem), { statusCode: 422, details });
};

/** The lanes offered for new picks, in config order. */
export async function offeredLaneNames(conn?: Conn): Promise<string[]> {
  return offeredLanes(await getLanesConfig(conn));
}

/** New picks, spelled as the config spells them; 422 lane_not_offered, lane_twice or too_many_lanes. */
export async function checkLanes(picks: readonly string[], opts: { max?: number; conn?: Conn } = {}): Promise<string[]> {
  const offered = await offeredLaneNames(opts.conn);
  const out = pickLanes(picks, offered, opts.max ?? offered.length);
  return "lanes" in out ? out.lanes : refuse(out);
}

/** One lane (a corner's, a brand's), or null to clear it. */
export async function checkLane(lane: string | null, conn?: Conn): Promise<string | null> {
  return lane === null ? null : (await checkLanes([lane], { max: 1, conn }))[0];
}

/**
 * A party's lanes and "Something else" as they'll be stored: 0 to 3 offered lanes, the text through the name filter
 * (422 name_not_allowed, field laneOther), and a public party with at least one of them (422 lanes_required).
 */
export async function checkPartyLanes(p: { visibility: "public" | "private"; lanes: readonly string[]; laneOther?: string | null }, conn?: Conn) {
  const lanes = await checkLanes(p.lanes, { max: MAX_PARTY_LANES, conn });
  const laneOther = p.laneOther ? await cleanName("laneOther", p.laneOther, conn) : null;
  if (partyLanesMissing({ visibility: p.visibility, lanes, laneOther })) throw Object.assign(new Error(LANES_REQUIRED), { statusCode: 422 });
  return { lanes, laneOther };
}
