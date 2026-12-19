import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_HOST_WRITTEN_RULES, partyTemplatesConfigSchema } from "@contestly/shared";

/**
 * The launch templates (packages/db/seed/launch-templates.json) ship in migration 0074, and their lanes in 0080. A bad
 * edit to the file fails here, in CI, not in a migration on a server; and the migrations must carry exactly what the file says.
 */
const root = fileURLToPath(new URL("../../../", import.meta.url));
const launchFile = JSON.parse(readFileSync(`${root}packages/db/seed/launch-templates.json`, "utf8")) as { templates: unknown[] };
const launch = () => partyTemplatesConfigSchema.parse({ ...launchFile, rules: DEFAULT_HOST_WRITTEN_RULES });

/** The templates 0074 inserts: the one dollar-quoted JSON literal in the migration. */
function migrationTemplates(): unknown {
  const sql = readFileSync(`${root}packages/db/drizzle/0074_launch_templates.sql`, "utf8");
  const m = sql.match(/\$launch\$(.*)\$launch\$/s);
  if (!m) throw new Error("0074 has no $launch$ literal");
  return JSON.parse(m[1]);
}

/** The lanes 0080 adds to a launch template without any: its VALUES list, id → lanes. */
function migrationLanes(): Map<string, string[]> {
  const sql = readFileSync(`${root}packages/db/drizzle/0080_lanes_official.sql`, "utf8");
  const m = sql.match(/\(VALUES (.*?)\) AS v/);
  if (!m) throw new Error("0080 has no lanes VALUES");
  return new Map([...m[1].matchAll(/\('([^']+)', '([^']+)'::jsonb\)/g)].map((v) => [v[1], JSON.parse(v[2]) as string[]]));
}

describe("launch templates", () => {
  it("parse as a party template config", () => {
    expect(() => launch()).not.toThrow();
    expect(launch().templates).toHaveLength(10);
  });

  it("are offered in production: none hidden, none a sample", () => {
    for (const t of launch().templates) expect([t.id, t.hidden, t.sample]).toEqual([t.id, false, false]);
  });

  it("are what migrations 0074 and 0080 insert", () => {
    const lanes = migrationLanes();
    const migrated = (migrationTemplates() as { id: string }[]).map((t) => ({ ...t, ...(lanes.has(t.id) ? { lanes: lanes.get(t.id) } : {}) }));
    expect(partyTemplatesConfigSchema.parse({ templates: migrated, rules: DEFAULT_HOST_WRITTEN_RULES }).templates).toEqual(launch().templates);
  });
});
