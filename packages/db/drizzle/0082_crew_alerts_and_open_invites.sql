ALTER TABLE "crew_invites" ADD COLUMN "connected" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "crew_members" ADD COLUMN "alerts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "crew_invites_from" text DEFAULT 'anyone' NOT NULL;--> statement-breakpoint
CREATE INDEX "crew_invites_strangers_idx" ON "crew_invites" USING btree ("inviter_id","created_at") WHERE not connected;