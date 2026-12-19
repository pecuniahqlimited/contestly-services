/**
 * Lanes as admin config (19 Dec 2026): the list, in order, each offered or retired; every save a new version, logged
 * with a reason. A lane is never removed (parties, corners and people keep it), only retired. And what hosts typed
 * as "Something else", so admins can see which lanes to add.
 */
import type { FastifyInstance } from "fastify";
import { and, desc, gte, isNotNull, sql } from "drizzle-orm";
import { db, getLanesConfig, parties, recordAdminAction, setLanesConfig } from "@contestly/db";
import { LANE_SUGGESTION_DAYS, adminLanesUpdateSchema, adminLanesViewSchema, laneSuggestionsSchema, type AdminLanesView, type LaneSuggestions } from "@contestly/shared";
import { requireAdmin } from "../auth.js";
import { httpError } from "../httpError.js";

const DAY_MS = 86_400_000;
/** The most suggestions listed. */
const SUGGESTIONS_SHOWN = 200;

export async function adminLanesRoutes(app: FastifyInstance) {
  app.get("/admin/lanes", async (req): Promise<AdminLanesView> => {
    requireAdmin(req);
    return adminLanesViewSchema.parse(await getLanesConfig());
  });

  /** The whole list as a new version. Every lane already there stays (retire it instead: 409 lane_removed, with the lane). */
  app.put("/admin/lanes", async (req): Promise<AdminLanesView> => {
    const admin = requireAdmin(req);
    const { lanes, reason } = adminLanesUpdateSchema.parse(req.body);
    return db.transaction(async (tx) => {
      const before = await getLanesConfig(tx);
      const kept = new Set(lanes.map((l) => l.name.toLowerCase()));
      const removed = before.lanes.find((l) => !kept.has(l.name.toLowerCase()));
      if (removed) throw httpError(409, "lane_removed", { lane: removed.name });
      const after = await setLanesConfig({ lanes, version: before.version + 1 }, tx);
      await recordAdminAction(tx, { adminUserId: admin.id, action: "config.lanes", targetType: "config", targetId: "lanes", reason, before, after });
      return adminLanesViewSchema.parse(after);
    });
  });

  /** "Something else" texts on parties made in the last 90 days, folded (case and spacing), most used first. */
  app.get("/admin/lanes/suggestions", async (req): Promise<LaneSuggestions> => {
    requireAdmin(req);
    const key = sql`lower(${parties.laneOther})`;
    const rows = await db.select({
      text: sql<string>`mode() within group (order by ${parties.laneOther})`, count: sql<number>`count(*)::int`, last: sql<Date>`max(${parties.createdAt})`,
    }).from(parties).where(and(isNotNull(parties.laneOther), gte(parties.createdAt, new Date(Date.now() - LANE_SUGGESTION_DAYS * DAY_MS))))
      .groupBy(key).orderBy(desc(sql`count(*)`), desc(sql`max(${parties.createdAt})`)).limit(SUGGESTIONS_SHOWN);
    return laneSuggestionsSchema.parse({
      days: LANE_SUGGESTION_DAYS,
      suggestions: rows.map((r) => ({ text: r.text, count: Number(r.count), lastUsedAt: new Date(r.last).toISOString() })),
    });
  });
}
