ALTER TABLE "parties" ADD COLUMN "cancel_code" text;--> statement-breakpoint
ALTER TABLE "parties" ADD COLUMN "cancel_counts" jsonb;--> statement-breakpoint
-- Parties cancelled before the code was kept: by the host or an admin is certain; by the system after going live is
-- technical. A system cancel before going live (too few players or an unplayable set) can't be told apart: left null.
UPDATE "parties" SET "cancel_code" = CASE
  WHEN "cancelled_by" = 'host' THEN 'host_cancelled'
  WHEN "cancelled_by" = 'admin' THEN 'admin_cancelled'
  WHEN "cancelled_by" = 'system' AND "live_at" IS NOT NULL THEN 'technical'
END WHERE "status" = 'cancelled' AND "cancel_code" IS NULL;--> statement-breakpoint
-- host_cancelled became party_cancelled (with its reason); pending ones keep going out under the new kind.
UPDATE "nudges" SET "kind" = 'party_cancelled',
  "data" = ("data" - 'entryBack') || '{"reason":"host_cancelled","forHost":false}'::jsonb
WHERE "kind" = 'host_cancelled';
