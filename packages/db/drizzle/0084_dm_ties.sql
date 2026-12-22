ALTER TABLE "chat_members" ADD COLUMN "accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "chat_members" ADD COLUMN "wrote_at" timestamp with time zone;--> statement-breakpoint
-- Who has written in each DM so far, from the lines themselves (a challenge card is its challenger's line). Accepting without replying left no trace before this, so accepted_at starts empty.
UPDATE "chat_members" m SET "wrote_at" = w.first_at
FROM (
  SELECT msg.thread_id, msg.user_id, min(msg.created_at) AS first_at
  FROM "chat_messages" msg JOIN "chat_threads" t ON t.id = msg.thread_id AND t.kind = 'dm'
  WHERE msg.user_id IS NOT NULL AND msg.kind::text IN ('text', 'sticker', 'voice', 'challenge_card')
  GROUP BY msg.thread_id, msg.user_id
) w
WHERE m.thread_id = w.thread_id AND m.user_id = w.user_id;--> statement-breakpoint
CREATE INDEX "chat_members_dm_tie_idx" ON "chat_members" USING btree ("user_id","thread_id") WHERE "chat_members"."state" = 'active' and ("chat_members"."accepted_at" is not null or "chat_members"."wrote_at" is not null);