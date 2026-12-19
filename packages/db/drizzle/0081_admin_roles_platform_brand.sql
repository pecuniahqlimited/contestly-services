ALTER TABLE "brands" ADD COLUMN "is_platform" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "admin_role" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "admin_role_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "admin_role_granted_by" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_admin_role_granted_by_users_id_fk" FOREIGN KEY ("admin_role_granted_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "brands_one_platform_idx" ON "brands" USING btree ("is_platform") WHERE is_platform;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_admin_role_check" CHECK ("admin_role" in ('admin', 'super_admin'));--> statement-breakpoint
-- Everyone who was an admin is an admin now (19 Dec 2026). Super admins come from SUPER_ADMIN_EMAILS at start-up,
-- or from a super admin in the console. The old column goes (stop, migrate, start: deploy notes).
UPDATE "users" SET "admin_role" = 'admin', "admin_role_since" = now() WHERE "is_admin";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "is_admin";