/** The admin's test push (POST /admin/push/test): the worker holds the push credentials, so it sends and answers through the job. */
import { QueueEvents } from "bullmq";
import { db, liveUser, recordAdminAction, users, type User } from "@contestly/db";
import { makeRedis, notifyQueue, QUEUE_PREFIX } from "@contestly/queue";
import { QUEUES } from "@contestly/shared";
import { PUSH_TEST_FAILED, PUSH_TEST_NO_ANSWER, pushTestResultSchema, type PushTestResult } from "@contestly/shared/pushTest";
import { and, eq } from "drizzle-orm";
import { httpError } from "./httpError.js";

/** How long the console waits for the worker. */
const ANSWER_WITHIN_MS = 15_000;
/** BullMQ's words when the wait runs out (it has no error class for it). */
const TIMED_OUT = /timed out before finishing/;

/** Logged first (that it was asked for), then sent once: a failed test isn't retried, the admin asks again. */
export async function sendPushTest(admin: User, userId: string): Promise<PushTestResult> {
  const [person] = await db.select({ id: users.id }).from(users).where(and(eq(users.id, userId), liveUser));
  if (!person) throw httpError(404, "not_found");
  await recordAdminAction(db, { adminUserId: admin.id, action: "user.push_test", targetType: "user", targetId: userId });
  const connection = makeRedis(); // QueueEvents listens on a duplicate and leaves this one to us
  const events = new QueueEvents(QUEUES.notify, { connection, prefix: QUEUE_PREFIX });
  try {
    await events.waitUntilReady();
    const job = await notifyQueue().add("push_test", { kind: "push_test", userId }, { attempts: 1 });
    return pushTestResultSchema.parse(await job.waitUntilFinished(events, ANSWER_WITHIN_MS));
  } catch (e) {
    const { message } = e as Error;
    throw TIMED_OUT.test(message) ? httpError(503, PUSH_TEST_NO_ANSWER) : httpError(502, PUSH_TEST_FAILED, { message });
  } finally {
    await events.close();
    connection.disconnect();
  }
}
