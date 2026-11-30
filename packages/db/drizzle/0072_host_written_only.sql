-- Host-written questions only (ADR 0020, row 2b). Stop the services, migrate, start (deploy notes).
-- A party still open or live keeps only its play order: reserves and unapproved drafts from the AI engine go, so
-- they can never be played. An open party left with too few questions is cancelled and refunded by the worker at its
-- start (startOrCancel), through the ledger as always.
DELETE FROM "party_questions" q USING "parties" p
WHERE q."party_id" = p."id" AND p."status" IN ('open', 'live') AND (q."reserve" OR q."status" = 'draft');--> statement-breakpoint
DROP TABLE "ai_routing_configs" CASCADE;--> statement-breakpoint
DROP TABLE "bank_questions" CASCADE;--> statement-breakpoint
DROP TABLE "file_chunks" CASCADE;--> statement-breakpoint
DROP TABLE "party_files" CASCADE;--> statement-breakpoint
DROP TABLE "provider_calls" CASCADE;--> statement-breakpoint
DROP TABLE "question_generations" CASCADE;--> statement-breakpoint
DROP TABLE "question_reviews" CASCADE;--> statement-breakpoint
DROP TABLE "verification_cache" CASCADE;--> statement-breakpoint
ALTER TABLE "moderation_items" DROP COLUMN "transcript";--> statement-breakpoint
ALTER TABLE "moderation_items" DROP COLUMN "provider";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "brief";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "recent_period";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "difficulty";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "formats";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "spec_summary";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "mode";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "questions_status";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "questions_error";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "forge_progress";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "start_follow_up";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "play_stats_recorded_at";--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "host_question_count";--> statement-breakpoint
ALTER TABLE "party_questions" DROP COLUMN "reserve";--> statement-breakpoint
ALTER TABLE "party_questions" DROP COLUMN "source_ref";--> statement-breakpoint
ALTER TABLE "party_questions" DROP COLUMN "host_authored";--> statement-breakpoint
ALTER TABLE "party_questions" DROP COLUMN "edit_check";--> statement-breakpoint
ALTER TABLE "party_questions" DROP COLUMN "host_written";--> statement-breakpoint
ALTER TABLE "voice_notes" DROP COLUMN "measured_ms";--> statement-breakpoint
ALTER TABLE "voice_notes" DROP COLUMN "transcribed_at";--> statement-breakpoint
DROP TYPE "public"."bank_question_status";--> statement-breakpoint
DROP TYPE "public"."difficulty_source";--> statement-breakpoint
DROP TYPE "public"."generation_outcome";--> statement-breakpoint
DROP TYPE "public"."party_difficulty";--> statement-breakpoint
DROP TYPE "public"."party_file_status";--> statement-breakpoint
DROP TYPE "public"."party_mode";--> statement-breakpoint
DROP TYPE "public"."questions_status";--> statement-breakpoint
-- Nothing uses embeddings any more (ADR 0020 §1).
DROP EXTENSION IF EXISTS vector;