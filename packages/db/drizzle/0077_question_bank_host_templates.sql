CREATE TABLE "host_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"created_by_user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"occasion" text NOT NULL,
	"cover_color" text NOT NULL,
	"cover_emoji" text NOT NULL,
	"seconds_per_question" integer NOT NULL,
	"questions" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "question_bank" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"content_key" text NOT NULL,
	"format" "question_format" NOT NULL,
	"question" jsonb NOT NULL,
	"search_text" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "question_bank_uses" (
	"entry_id" uuid NOT NULL,
	"party_id" uuid NOT NULL,
	"party_question_id" uuid NOT NULL,
	CONSTRAINT "question_bank_uses_entry_id_party_id_pk" PRIMARY KEY("entry_id","party_id")
);
--> statement-breakpoint
ALTER TABLE "parties" ADD COLUMN "extended_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "host_templates" ADD CONSTRAINT "host_templates_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "host_templates" ADD CONSTRAINT "host_templates_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_bank" ADD CONSTRAINT "question_bank_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_bank_uses" ADD CONSTRAINT "question_bank_uses_entry_id_question_bank_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."question_bank"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_bank_uses" ADD CONSTRAINT "question_bank_uses_party_id_parties_id_fk" FOREIGN KEY ("party_id") REFERENCES "public"."parties"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_bank_uses" ADD CONSTRAINT "question_bank_uses_party_question_id_party_questions_id_fk" FOREIGN KEY ("party_question_id") REFERENCES "public"."party_questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "host_templates_owner_idx" ON "host_templates" USING btree ("owner_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "question_bank_owner_key" ON "question_bank" USING btree ("owner_id","content_key");--> statement-breakpoint
CREATE INDEX "question_bank_owner_idx" ON "question_bank" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "question_bank_uses_party_idx" ON "question_bank_uses" USING btree ("party_id");--> statement-breakpoint
CREATE INDEX "question_bank_uses_question_idx" ON "question_bank_uses" USING btree ("party_question_id");