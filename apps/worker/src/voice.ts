/**
 * Voice notes after they're sent: cleaned out of storage when nobody sent the upload or retention has passed. Objects go first, then rows, so a
 * crash in between leaves something the next run finishes.
 */
import { and, eq, isNotNull, lt } from "drizzle-orm";
import { db, getChatConfig, moderationItems, voiceNotes } from "@contestly/db";
import type { ObjectStore } from "@contestly/storage";

const HOUR_MS = 3_600_000;
const PURGE_BATCH = 500;

/** Uploads nobody sent, past unattachedVoiceHours: object and row go. Sent notes past voiceRetentionDays: object goes, the line shows "expired". */
export async function purgeVoiceNotes(store: ObjectStore, now = new Date()) {
  const cfg = await getChatConfig();
  const unsent = await db.select().from(voiceNotes)
    .where(and(eq(voiceNotes.status, "pending"), lt(voiceNotes.createdAt, new Date(now.getTime() - cfg.unattachedVoiceHours * HOUR_MS)))).limit(PURGE_BATCH);
  for (const n of unsent) {
    await store.remove(n.objectKey);
    await db.delete(voiceNotes).where(and(eq(voiceNotes.id, n.id), eq(voiceNotes.status, "pending")));
  }
  const old = await db.select().from(voiceNotes)
    .where(and(eq(voiceNotes.status, "attached"), isNotNull(voiceNotes.attachedAt), lt(voiceNotes.attachedAt, new Date(now.getTime() - cfg.voiceRetentionDays * 24 * HOUR_MS)))).limit(PURGE_BATCH);
  for (const n of old) {
    await store.remove(n.objectKey);
    await db.update(voiceNotes).set({ status: "expired" }).where(eq(voiceNotes.id, n.id));
  }
  return { unsent: unsent.length, expired: old.length };
}
