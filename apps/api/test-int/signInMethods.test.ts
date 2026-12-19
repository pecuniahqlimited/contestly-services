/**
 * Sign-in methods (ADR 0018 §4): the email code always, Google and Apple only while the admin has them on.
 * The config's refusals (4.8, a reason) and its log; GET /config carrying it; the start, callback and exchange
 * refused with sign_in_method_off while a method is off, and the whole round trip working while it's on
 * (the dev stub provider, the Firebase Auth emulator for the token); a code issued before a switch-off refused.
 */
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { adminActions, db, getSignInConfig, setSignInConfig, sql, type User } from "@contestly/db";
import { APPLE_REQUIRED_WITH_GOOGLE, DEFAULT_SIGN_IN_CONFIG, SIGN_IN_METHOD_OFF, publicConfigSchema, type OAuthProvider } from "@contestly/shared";
import { as, makeUser, testApp } from "./harness.js";

type App = Awaited<ReturnType<typeof testApp>>["app"];
let app: App;
let admin: User, member: User;

beforeAll(async () => {
  ({ app } = await testApp());
  admin = await makeUser("signinadmin", { adminRole: "admin" });
  member = await makeUser("signinmember");
  await setSignInConfig(DEFAULT_SIGN_IN_CONFIG);
});
afterAll(async () => {
  await setSignInConfig(DEFAULT_SIGN_IN_CONFIG);
  await app.close();
  await sql.end();
});

const put = (methods: { google: boolean; apple: boolean }, reason = "launch plan") =>
  app.inject({ method: "PUT", url: "/admin/sign-in-methods", headers: as(admin), payload: { methods, reason } });
const configMethods = async () => publicConfigSchema.parse((await app.inject({ method: "GET", url: "/config" })).json()).signInMethods;

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const start = (provider: OAuthProvider, challenge = pkce().challenge) =>
  app.inject({ method: "POST", url: "/auth/oauth/start", headers: as(member), payload: { provider, returnTo: "contestly://auth", challenge } });

/** Start, sign in at the dev stub as the member, and follow the browser to the callback. Returns the callback's reply. */
async function toCallback(provider: OAuthProvider) {
  const { verifier, challenge } = pkce();
  const started = await start(provider, challenge);
  expect(started.statusCode).toBe(200);
  const atProvider = new URL(started.json().url);
  atProvider.searchParams.set("login_hint", member.email!);
  const stub = await app.inject({ method: "GET", url: `${atProvider.pathname}${atProvider.search}` });
  expect(stub.statusCode).toBe(302);
  const back = new URL(stub.headers.location as string);
  return { verifier, callback: () => app.inject({ method: "GET", url: `${back.pathname}${back.search}` }) };
}
const exchange = (code: string, verifier: string) => app.inject({ method: "POST", url: "/auth/exchange", headers: as(member), payload: { code, verifier } });

describe("the sign-in methods config", () => {
  it("starts with Google and Apple off, the email code needing no switch", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/sign-in-methods", headers: as(admin) });
    expect(res.json()).toEqual({ methods: { google: false, apple: false }, version: 0 });
    expect(await configMethods()).toEqual({ google: false, apple: false });
  });

  it("refuses Google without Apple (App Store 4.8), and a save without a reason", async () => {
    const half = await put({ google: true, apple: false });
    expect([half.statusCode, half.json().error]).toEqual([400, APPLE_REQUIRED_WITH_GOOGLE]);
    expect((await put({ google: true, apple: true }, "")).statusCode).toBe(400);
    expect(await getSignInConfig()).toEqual(DEFAULT_SIGN_IN_CONFIG);
  });

  it("saves a new version, logged with the reason, and GET /config follows it", async () => {
    const appleOnly = await put({ google: false, apple: true }, "apple first");
    expect(appleOnly.json()).toEqual({ methods: { google: false, apple: true }, version: 1 });
    expect(await configMethods()).toEqual({ google: false, apple: true });
    const both = await put({ google: true, apple: true }, "both on");
    expect(both.json()).toEqual({ methods: { google: true, apple: true }, version: 2 });
    const [logged] = await db.select().from(adminActions)
      .where(and(eq(adminActions.adminUserId, admin.id), eq(adminActions.action, "config.sign_in_methods"))).orderBy(desc(adminActions.createdAt)).limit(1);
    expect([logged.reason, logged.before, logged.after]).toEqual(["both on", { google: false, apple: true, version: 1 }, { google: true, apple: true, version: 2 }]);
    await setSignInConfig(DEFAULT_SIGN_IN_CONFIG);
    expect(await configMethods()).toEqual({ google: false, apple: false });
  });
});

describe("Google and Apple on the server", () => {
  it("refuse the start while off", async () => {
    await setSignInConfig(DEFAULT_SIGN_IN_CONFIG);
    for (const provider of ["google", "apple"] as const) {
      const res = await start(provider);
      expect([res.statusCode, res.json().error, res.json().details]).toEqual([403, SIGN_IN_METHOD_OFF, { provider }]);
    }
  });

  it("work end to end while on: start, callback, exchange", async () => {
    await setSignInConfig({ google: true, apple: true, version: 0 });
    for (const provider of ["google", "apple"] as const) {
      const { verifier, callback } = await toCallback(provider);
      const cb = await callback();
      expect(cb.statusCode).toBe(302);
      const code = new URL(cb.headers.location as string).searchParams.get("code")!;
      const out = await exchange(code, verifier);
      expect([out.statusCode, out.json().account, !!out.json().customToken]).toEqual([200, "existing", true]);
    }
  });

  it("refuse the callback, with a page and no code, for a method switched off after the browser left", async () => {
    await setSignInConfig({ google: true, apple: true, version: 0 });
    const { callback } = await toCallback("google");
    await setSignInConfig({ google: false, apple: true, version: 0 });
    const cb = await callback();
    expect(cb.statusCode).toBe(403);
    expect(cb.headers.location).toBeUndefined();
    expect(cb.body).toContain(SIGN_IN_METHOD_OFF);
  });

  it("refuse a code issued before its method was switched off", async () => {
    await setSignInConfig({ google: true, apple: true, version: 0 });
    const { verifier, callback } = await toCallback("apple");
    const code = new URL((await callback()).headers.location as string).searchParams.get("code")!;
    await setSignInConfig(DEFAULT_SIGN_IN_CONFIG);
    const out = await exchange(code, verifier);
    expect([out.statusCode, out.json().error]).toEqual([403, SIGN_IN_METHOD_OFF]);
    await setSignInConfig({ google: true, apple: true, version: 0 });
    expect((await exchange(code, verifier)).json().error).toBe("invalid_or_expired_code");
    await setSignInConfig(DEFAULT_SIGN_IN_CONFIG);
  });
});
