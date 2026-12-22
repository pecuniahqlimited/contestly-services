/**
 * Sending a chat line from a room, the same way from the party room and the inbox room: rate limit,
 * postMessage (packages/db: the thread's rules, masking, mentions, the client message id), ack the
 * sender, publish the line, then the follow-ups (message and mention nudges). Rooms check their
 * own rules first (the party's phase; whether a party can be written to from outside its room).
 */
import type { Client } from "colyseus";
import { getChatConfig, lineDeliveries, postMessage, type ChatSender, type ChatThread } from "@contestly/db";
import { makeRedis, notifyQueue, valkeyCounter } from "@contestly/queue";
import { objectStoreFromEnv, type ObjectStore } from "@contestly/storage";
import { MSG, chatRateCheck, type ChatMessage, type ChatSend, type RoomError, type WindowCounter } from "@contestly/shared";

/** What a room publishes on: its Colyseus presence (Valkey). */
export interface Publisher {
  publish(topic: string, data: unknown): unknown;
}

let counter: WindowCounter | undefined;
let store: ObjectStore | undefined;
const rate = () => (counter ??= valkeyCounter(makeRedis()));
const storage = () => (store ??= objectStoreFromEnv());
const notify = notifyQueue();

type Refusal = Error & { statusCode: number; details?: { until?: string } };
const isRefusal = (e: unknown): e is Refusal => e instanceof Error && typeof (e as { statusCode?: unknown }).statusCode === "number";

/** A refused line as MSG.error: the code, which line, and a chat timeout's end (details.until), as HTTP sends it. */
export function refusalMessage(e: Refusal, clientMsgId: string): RoomError {
  const until = e.details?.until;
  return { error: e.message, clientMsgId, ...(until ? { until } : {}) };
}

export async function sendLine(presence: Publisher, client: Client, thread: ChatThread, sender: ChatSender, body: ChatSend): Promise<void> {
  const cfg = await getChatConfig();
  const limited = await chatRateCheck(rate(), sender.id, cfg);
  if (limited) return void client.send(MSG.error, { error: "rate_limited", clientMsgId: body.clientMsgId, retryAfter: limited.retryAfter });

  let posted;
  try {
    posted = await postMessage({ thread, sender, ...body }, {
      cfg,
      // The upload URL signed its exact length, so a stored object of that size is the one we handed out.
      voiceUploaded: async (note) => (await storage().head(note.objectKey))?.bytes === note.bytes,
    });
  } catch (e) {
    if (!isRefusal(e)) throw e;
    return void client.send(MSG.error, refusalMessage(e, body.clientMsgId));
  }
  client.send(MSG.chatAck, { clientMsgId: body.clientMsgId, duplicate: posted.duplicate, message: posted.message });
  if (posted.duplicate) return;

  await publishLine(presence, posted.message);
  // A party's chat pushes only its mentions; a DM's or a crew's line is worth one itself (who gets it: emitChatLine).
  if (thread.kind !== "party") await notify.add("chat_line", { kind: "chat_line", messageId: posted.message.id, mentionedUserIds: posted.mentionedUserIds });
  if (posted.mentionedUserIds.length) {
    await notify.add("chat_mention", { kind: "chat_mention", threadId: thread.id, messageId: posted.message.id, fromUserId: sender.id, toUserIds: posted.mentionedUserIds });
  }
}

/** After commit: the line to its thread's channel, and to members' inboxes for DMs and crews (lineDeliveries). */
export async function publishLine(presence: Publisher, message: ChatMessage) {
  for (const d of await lineDeliveries(message)) presence.publish(d.channel, d.payload);
}

/** Valkey pub/sub hands RedisPresence callbacks parsed JSON and LocalPresence the raw string. */
export const parsePublished = <T>(raw: unknown): T => (typeof raw === "string" ? JSON.parse(raw) : raw) as T;

/** How many line ids a room remembers to drop a repeat (a worker job replayed after its commit republishes its line). */
export const RECENT_LINES_KEPT = 200;

/**
 * True the first time a line id is seen, false for a repeat. Remembers the last `kept` ids, so a line
 * published twice reaches clients once.
 */
export function firstSighting(kept = RECENT_LINES_KEPT) {
  const seen = new Set<string>();
  return (id: string): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > kept) seen.delete(seen.values().next().value!);
    return true;
  };
}
