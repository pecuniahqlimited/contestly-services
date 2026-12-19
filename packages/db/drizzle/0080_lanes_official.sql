-- Lanes, corner discovery and the official tick (19 Dec 2026). Drops parties.category: stop, migrate, start (deploy notes).
ALTER TABLE "corners" ADD COLUMN "official" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "parties" ADD COLUMN "lanes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "parties" ADD COLUMN "lane_other" text;--> statement-breakpoint
-- A party's one category becomes its first and only lane.
UPDATE "parties" SET "lanes" = ARRAY["category"] WHERE "category" IS NOT NULL AND btrim("category") <> '';--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "category";--> statement-breakpoint
-- The launch templates' lanes: a new version of the template config, adding `lanes` only to a launch template that
-- doesn't have one yet, so an admin's edit (to it or anything else) is never overwritten. Nothing to add: no version.
-- packages/db/seed/launch-templates.json carries the same lanes (apps/api/test/launchTemplates.test.ts checks).
INSERT INTO "party_template_configs" ("version", "config", "reason")
SELECT c."version" + 1,
  jsonb_set(c."config", '{templates}', COALESCE((
    SELECT jsonb_agg(CASE WHEN m."lanes" IS NOT NULL AND (e->'lanes') IS NULL THEN e || jsonb_build_object('lanes', m."lanes") ELSE e END ORDER BY n)
    FROM jsonb_array_elements(c."config"->'templates') WITH ORDINALITY AS x(e, n)
    LEFT JOIN (SELECT * FROM (VALUES ('game-night', '["General knowledge"]'::jsonb), ('afrobeats-nollywood', '["Afrobeats", "Nollywood"]'::jsonb)) AS v("id", "lanes")) m ON m."id" = e->>'id'
  ), '[]'::jsonb)),
  'Lanes on the launch templates'
FROM (SELECT "version", "config" FROM "party_template_configs" ORDER BY "version" DESC LIMIT 1) c
WHERE EXISTS (
  SELECT 1 FROM jsonb_array_elements(c."config"->'templates') AS t(e)
  JOIN (SELECT * FROM (VALUES ('game-night', '["General knowledge"]'::jsonb), ('afrobeats-nollywood', '["Afrobeats", "Nollywood"]'::jsonb)) AS v("id", "lanes")) m ON m."id" = e->>'id'
  WHERE (e->'lanes') IS NULL
);--> statement-breakpoint
-- About you's lanes question (ADR 0009): a new version of the person set with "Pick your lanes" right after
-- "Saturday night. Where are you?". Only when the current set has that question, no lanes question yet and room for one
-- (8 at most); otherwise the admin adds it in the console. Brands' set: unchanged.
INSERT INTO "about_configs" ("audience", "version", "config")
SELECT 'person', c."version" + 1,
  c."config" || jsonb_build_object('questions', (
    SELECT jsonb_agg(q ORDER BY ord) FROM (
      SELECT e AS q, n * 2 AS ord FROM jsonb_array_elements(c."config"->'questions') WITH ORDINALITY AS x(e, n)
      UNION ALL
      SELECT '{"id":"lanes","prompt":"Pick your lanes","hint":"Pick what you''re into","kind":"lanes","min":1,"options":[]}'::jsonb, n * 2 + 1
      FROM jsonb_array_elements(c."config"->'questions') WITH ORDINALITY AS y(e, n) WHERE e->>'id' = 'saturday'
    ) s))
FROM (SELECT "version", "config" FROM "about_configs" WHERE "audience" = 'person' ORDER BY "version" DESC LIMIT 1) c
WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(c."config"->'questions') AS e WHERE e->>'id' = 'saturday')
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c."config"->'questions') AS e WHERE e->>'kind' = 'lanes' OR e->>'id' = 'lanes')
  AND jsonb_array_length(c."config"->'questions') < 8;
