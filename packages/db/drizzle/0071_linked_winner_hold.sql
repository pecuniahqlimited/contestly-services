ALTER TABLE "held_prizes" DROP CONSTRAINT "held_prizes_decision_known";--> statement-breakpoint
ALTER TABLE "held_prizes" DROP CONSTRAINT "held_prizes_requested_by_user_id_users_id_fk";
--> statement-breakpoint
ALTER TABLE "held_prizes" DROP COLUMN "requested_decision";--> statement-breakpoint
ALTER TABLE "held_prizes" DROP COLUMN "requested_by_user_id";--> statement-breakpoint
ALTER TABLE "held_prizes" DROP COLUMN "request_reason";--> statement-breakpoint
ALTER TABLE "held_prizes" DROP COLUMN "requested_at";--> statement-breakpoint
-- The linked-winner hold (ADR 0020 §9): one admin decides (the two-admin request columns above go), and the prize
-- rules lose ADR 0015's outlier, share, repeat and newcomer checks and gain the threshold, ₦0 to start (every linked
-- cash prize waits for an admin). A new config version; the templates carry over. Parties keep the copy they were
-- made with; settlement reads the current rules for a copy from before this.
INSERT INTO "party_template_configs" ("version", "config")
SELECT c."version" + 1, jsonb_build_object(
  'templates', c."config"->'templates',
  'rules', jsonb_build_object(
    'capsByHost', c."config"->'rules'->'capsByHost',
    'linkedHoldThresholdKobo', 0,
    'recentBlockDays', c."config"->'rules'->'recentBlockDays',
    'newAccountDays', c."config"->'rules'->'newAccountDays',
    'ipWindowHoursBefore', c."config"->'rules'->'ipWindowHoursBefore',
    'maxAccountsPerIp', c."config"->'rules'->'maxAccountsPerIp'))
FROM "party_template_configs" c
ORDER BY c."version" DESC
LIMIT 1;
