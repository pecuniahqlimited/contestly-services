-- Challenges become Climb head-to-heads (ADR 0020 decision 13, roadmap row 2c): run_challenges and their fixed rounds
-- replace party_challenges; a challenge run is a climb_runs row with run_challenge_id, kept out of every Climb stat.
ALTER TYPE "public"."chat_message_kind" ADD VALUE 'challenge_card';--> statement-breakpoint
ALTER TYPE "public"."feed_kind" ADD VALUE 'challenge_played';--> statement-breakpoint
CREATE TABLE "run_challenge_invitees" (
	"challenge_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"declined_at" timestamp with time zone,
	"run_id" uuid,
	CONSTRAINT "run_challenge_invitees_challenge_id_user_id_pk" PRIMARY KEY("challenge_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "run_challenge_rounds" (
	"challenge_id" uuid NOT NULL,
	"stage_idx" integer NOT NULL,
	"round_idx" integer NOT NULL,
	"game_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"seconds" integer NOT NULL,
	CONSTRAINT "run_challenge_rounds_challenge_id_stage_idx_round_idx_pk" PRIMARY KEY("challenge_id","stage_idx","round_idx")
);
--> statement-breakpoint
CREATE TABLE "run_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"challenger_user_id" uuid NOT NULL,
	"source_run_id" uuid NOT NULL,
	"ladder_version" integer NOT NULL,
	"seed" integer NOT NULL,
	"message" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP TABLE "party_challenge_invitees" CASCADE;--> statement-breakpoint
DROP TABLE "party_challenges" CASCADE;--> statement-breakpoint
-- Party challenges' nudges (ADR 0019) carried a party's data the new kinds don't read; dev rows only (ADR 0020 decision 13).
DELETE FROM "nudges" WHERE "kind" IN ('challenge_received', 'challenge_accepted', 'challenge_join_reminder');--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "card_challenge_id" uuid;--> statement-breakpoint
ALTER TABLE "climb_runs" ADD COLUMN "run_challenge_id" uuid;--> statement-breakpoint
ALTER TABLE "run_challenge_invitees" ADD CONSTRAINT "run_challenge_invitees_challenge_id_run_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."run_challenges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenge_invitees" ADD CONSTRAINT "run_challenge_invitees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenge_invitees" ADD CONSTRAINT "run_challenge_invitees_thread_id_chat_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."chat_threads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenge_invitees" ADD CONSTRAINT "run_challenge_invitees_run_id_climb_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."climb_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenge_rounds" ADD CONSTRAINT "run_challenge_rounds_challenge_id_run_challenges_id_fk" FOREIGN KEY ("challenge_id") REFERENCES "public"."run_challenges"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenges" ADD CONSTRAINT "run_challenges_challenger_user_id_users_id_fk" FOREIGN KEY ("challenger_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenges" ADD CONSTRAINT "run_challenges_source_run_id_climb_runs_id_fk" FOREIGN KEY ("source_run_id") REFERENCES "public"."climb_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_challenges" ADD CONSTRAINT "run_challenges_ladder_version_climb_ladders_version_fk" FOREIGN KEY ("ladder_version") REFERENCES "public"."climb_ladders"("version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_challenge_invitees_user_idx" ON "run_challenge_invitees" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "run_challenges_challenger_idx" ON "run_challenges" USING btree ("challenger_user_id");--> statement-breakpoint
ALTER TABLE "chat_messages" ADD CONSTRAINT "chat_messages_card_challenge_id_run_challenges_id_fk" FOREIGN KEY ("card_challenge_id") REFERENCES "public"."run_challenges"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "climb_runs" ADD CONSTRAINT "climb_runs_run_challenge_id_run_challenges_id_fk" FOREIGN KEY ("run_challenge_id") REFERENCES "public"."run_challenges"("id") ON DELETE no action ON UPDATE no action;