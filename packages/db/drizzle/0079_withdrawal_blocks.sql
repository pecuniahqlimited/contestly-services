CREATE TABLE "withdrawal_blocks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"required_action" text,
	"note" text NOT NULL,
	"ref" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"clear_reason" text,
	"clear_requested_by_user_id" uuid,
	"clear_requested_at" timestamp with time zone,
	"cleared_by_user_id" uuid,
	"cleared_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "withdrawal_blocks" ADD CONSTRAINT "withdrawal_blocks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_blocks" ADD CONSTRAINT "withdrawal_blocks_clear_requested_by_user_id_users_id_fk" FOREIGN KEY ("clear_requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawal_blocks" ADD CONSTRAINT "withdrawal_blocks_cleared_by_user_id_users_id_fk" FOREIGN KEY ("cleared_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "withdrawal_blocks_source_ref" ON "withdrawal_blocks" USING btree ("source","ref");--> statement-breakpoint
CREATE INDEX "withdrawal_blocks_user_not_cleared" ON "withdrawal_blocks" USING btree ("user_id") WHERE status <> 'cleared';