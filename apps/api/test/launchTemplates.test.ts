import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_HOST_WRITTEN_RULES, partyTemplatesConfigSchema } from "@contestly/shared";

/**
 * The launch templates (packages/db/seed/launch-templates.json) ship in migration 0074. A bad edit to the file fails
 * here, in CI, not in a migration on a server; and the migration must carry exactly what the file says.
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

describe("launch templates", () => {
  it("parse as a party template config", () => {
    expect(() => launch()).not.toThrow();
    expect(launch().templates).toHaveLength(10);
  });

  it("are offered in production: none hidden, none a sample", () => {
    for (const t of launch().templates) expect([t.id, t.hidden, t.sample]).toEqual([t.id, false, false]);
  });

  it("are what migration 0074 inserts", () => {
    expect(migrationTemplates()).toEqual(launch().templates);
  });
});
