/** Which push provider the worker runs with, and with whose credentials (the shell's Firebase project isn't the sign-in one). */
import { describe, expect, it, vi } from "vitest";
import type { PushSender } from "@contestly/db";
import { reportPushAtStartUp, selectPushSender } from "../src/push/index.js";
import { FcmPushSender } from "../src/push/fcm.js";

const account = (project_id: string) => JSON.stringify({ project_id, client_email: `push@${project_id}.example`, private_key: "not a key" });
const prod = { NODE_ENV: "production", PUSH_PROVIDER: "fcm", FIREBASE_PROJECT_ID: "sign-in", FIREBASE_SERVICE_ACCOUNT_JSON: account("sign-in") };
const errorOf = async (s: PushSender) => {
  const check = await s.checkCredentials!();
  return check.ok ? null : check.error;
};

describe("push in production", () => {
  it.each([undefined, "", "log"])("won't start with PUSH_PROVIDER=%s", (PUSH_PROVIDER) => {
    expect(() => selectPushSender({ ...prod, PUSH_PROVIDER })).toThrow(/PUSH_PROVIDER must be fcm/);
  });
  it("starts with fcm", () => expect(selectPushSender(prod).name).toBe("fcm"));
  it("elsewhere the default only logs", () => expect(selectPushSender({ NODE_ENV: "development" }).name).toBe("log"));
});

describe("push credentials", () => {
  it("use push's own project and service account when they're set", async () => {
    const sender = selectPushSender({ ...prod, PUSH_FIREBASE_PROJECT_ID: "shell", PUSH_FIREBASE_SERVICE_ACCOUNT_JSON: account("shell") });
    expect(sender.projectId).toBe("shell");
    // Past the project check: only the fake key itself is wrong.
    expect(await errorOf(sender)).not.toMatch(/belongs to/);
  });
  it("fall back to the sign-in project's", async () => {
    const sender = selectPushSender({ ...prod, PUSH_FIREBASE_PROJECT_ID: "", PUSH_FIREBASE_SERVICE_ACCOUNT_JSON: "" });
    expect(sender.projectId).toBe("sign-in");
    expect(await errorOf(sender)).not.toMatch(/belongs to/);
  });
  it("another project's service account is caught before anything is sent", async () => {
    expect(await errorOf(selectPushSender({ ...prod, PUSH_FIREBASE_PROJECT_ID: "shell" }))).toBe("the service account belongs to sign-in, not shell");
  });
  it("a malformed service account is never quoted", async () => {
    expect(await errorOf(new FcmPushSender("shell", "{secret"))).toBe("the service account isn't valid JSON");
  });
});

describe("the start-up line", () => {
  const sender = (check: { ok: true } | { ok: false; error: string }): PushSender => ({ name: "fcm", projectId: "shell", send: vi.fn(), checkCredentials: async () => check });
  const logs = () => ({ log: vi.fn(), error: vi.fn() });
  it("says the project and whether the credentials work, sending nothing", async () => {
    const [good, bad, out] = [sender({ ok: true }), sender({ ok: false, error: "nope" }), logs()];
    await reportPushAtStartUp(good, { NODE_ENV: "production" }, out);
    await reportPushAtStartUp(bad, { NODE_ENV: "production" }, out);
    expect(out.log).toHaveBeenCalledWith(expect.stringContaining("shell: credentials OK"));
    expect(out.error).toHaveBeenCalledWith(expect.stringMatching(/shell: CREDENTIALS FAILED.*nope/));
    expect(good.send).not.toHaveBeenCalled();
  });
  it("is production's only", async () => {
    const out = logs();
    await reportPushAtStartUp(sender({ ok: true }), { NODE_ENV: "development" }, out);
    expect(out.log).not.toHaveBeenCalled();
  });
});
