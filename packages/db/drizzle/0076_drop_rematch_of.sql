ALTER TABLE "parties" DROP CONSTRAINT "parties_rematch_of_unique";--> statement-breakpoint
ALTER TABLE "parties" DROP CONSTRAINT "parties_rematch_of_parties_id_fk";
--> statement-breakpoint
ALTER TABLE "parties" DROP COLUMN "rematch_of";