/**
 * POST /admin/push/test: one test push to a person's devices, sent by the worker through the live push provider.
 * The console's contract: the `@contestly/shared/pushTest` subpath, which the root leaves out (the app's startup
 * never needs it).
 */
import { z } from "zod";
import { DEVICE_PLATFORMS } from "./nudges.js";

export const pushTestBodySchema = z.object({ userId: z.string().uuid() });
/** The worker didn't answer in time (503): it's down, or the push provider is slow. The push may still arrive. */
export const PUSH_TEST_NO_ANSWER = "push_test_no_answer";
/** The worker couldn't send at all (502): the provider's credentials, say. details.message is why. */
export const PUSH_TEST_FAILED = "push_test_failed";

/** sent: the provider took it. refused: it didn't (`error` is its answer). no_token / not_allowed: nothing to send to. */
export const PUSH_TEST_OUTCOMES = ["sent", "refused", "no_token", "not_allowed"] as const;
export const pushTestResultSchema = z.object({
  /** fcm, or log (nothing really sent). */
  provider: z.string(),
  /** The Firebase project it went through. */
  projectId: z.string().nullable(),
  /** Every device on the account, last seen first; never a token. */
  devices: z.array(z.object({
    platform: z.enum(DEVICE_PLATFORMS), appVersion: z.string(), lastSeenAt: z.string().datetime(),
    outcome: z.enum(PUSH_TEST_OUTCOMES), error: z.string().nullable(),
  })),
});
export type PushTestResult = z.infer<typeof pushTestResultSchema>;
