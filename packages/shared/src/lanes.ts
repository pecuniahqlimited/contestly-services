/**
 * Lanes (decided 19 Dec 2026): what a party is about and what a person is into. Admin config (app_config "lanes",
 * versioned, every save logged with a reason), not code: each lane has a name and whether it's offered for new
 * picks. A retired lane stays wherever it was already picked (parties, corners, people's lanes) but isn't offered.
 * Every rule about lanes reads the config through the helpers here; nothing compares against a fixed list.
 */
import { z } from "zod";

/** The lanes Contestly launched with, in order: the config's first version (version 0, never saved). */
export const LAUNCH_LANES = ["Afrobeats", "Football", "Nollywood", "General knowledge", "History", "Science", "Tech", "Fashion", "Food", "Geography", "Brain teasers", "Reality TV", "Maths", "Hip hop", "Sports"] as const;

export const MAX_LANE_CHARS = 30;
/** A party's lanes: none (a private party may have none) up to this many. */
export const MAX_PARTY_LANES = 3;
/** "Something else": the free text a host types when no lane fits. Admins only see it (GET /admin/lanes/suggestions). */
export const MAX_LANE_OTHER_CHARS = 40;

/** A lane's name, trimmed and with single spaces. */
export const laneNameSchema = z.string().transform((s) => s.trim().replace(/\s+/g, " ")).pipe(z.string().min(1).max(MAX_LANE_CHARS));

export const laneEntrySchema = z.object({ name: laneNameSchema, offered: z.boolean() });
export type Lane = z.infer<typeof laneEntrySchema>;

const lanesListSchema = z.array(laneEntrySchema).min(1).max(100).superRefine((lanes, ctx) => {
  const seen = new Set<string>();
  lanes.forEach((l, i) => {
    const key = l.name.toLowerCase();
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `"${l.name}" is there twice` });
    seen.add(key);
  });
  if (!lanes.some((l) => l.offered)) ctx.addIssue({ code: "custom", message: "at least one lane must be offered" });
});

/** app_config "lanes": the list in order, and its version (0: never saved, the launch list). */
export const lanesConfigSchema = z.object({ lanes: lanesListSchema, version: z.number().int().min(0) });
export type LanesConfig = z.infer<typeof lanesConfigSchema>;
export const DEFAULT_LANES_CONFIG: LanesConfig = { lanes: LAUNCH_LANES.map((name) => ({ name, offered: true })), version: 0 };

/** The lanes offered for new picks, in config order. */
export const offeredLanes = (cfg: Pick<LanesConfig, "lanes">): string[] => cfg.lanes.filter((l) => l.offered).map((l) => l.name);

/** A name as the list spells it, matched however it's cased or spaced ("hip  HOP" → "Hip hop"), or null if it isn't in the list. */
export function canonicalLane(name: string, list: readonly string[]): string | null {
  const key = name.trim().replace(/\s+/g, " ").toLowerCase();
  return list.find((l) => l.toLowerCase() === key) ?? null;
}

export type LanePickProblem = { problem: "lane_not_offered"; lane: string } | { problem: "lane_twice"; lane: string } | { problem: "too_many_lanes"; max: number };

/**
 * New picks against the offered list: each one offered (spelled as the list spells it), none twice, at most `max`.
 * Returns the picks as the list spells them, or the first problem.
 */
export function pickLanes(picks: readonly string[], offered: readonly string[], max = offered.length): { lanes: string[] } | LanePickProblem {
  const out: string[] = [];
  for (const p of picks) {
    const lane = canonicalLane(p, offered);
    if (!lane) return { problem: "lane_not_offered", lane: p };
    if (out.includes(lane)) return { problem: "lane_twice", lane };
    out.push(lane);
  }
  if (out.length > max) return { problem: "too_many_lanes", max };
  return { lanes: out };
}

/** 422 when a public party has no lane and no "Something else". */
export const LANES_REQUIRED = "lanes_required";

/** A public party needs at least one lane or a "Something else"; a private party may have neither. */
export const partyLanesMissing = (p: { visibility: "public" | "private"; lanes: readonly string[]; laneOther?: string | null }): boolean =>
  p.visibility === "public" && p.lanes.length === 0 && !p.laneOther;

// ---------------------------------------------------------------- admin

/** PUT /admin/lanes: the whole list, in order, as a new version. A lane can be retired (offered: false), never removed while in use. */
export const adminLanesUpdateSchema = z.object({ lanes: lanesListSchema, reason: z.string().trim().min(3).max(500) });
export const adminLanesViewSchema = lanesConfigSchema;
export type AdminLanesView = z.infer<typeof adminLanesViewSchema>;

/** GET /admin/lanes/suggestions: the "Something else" texts hosts typed, folded together, most used first. */
export const LANE_SUGGESTION_DAYS = 90;
export const laneSuggestionsSchema = z.object({
  days: z.number().int(),
  suggestions: z.array(z.object({ text: z.string(), count: z.number().int(), lastUsedAt: z.string().datetime() })),
});
export type LaneSuggestions = z.infer<typeof laneSuggestionsSchema>;
