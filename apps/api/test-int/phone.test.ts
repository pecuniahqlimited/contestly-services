/**
 * The phone switch (app_config "phone", off at launch, 18 Dec 2026): the admin's config and its log, GET /config
 * carrying it, and the phone routes refused with 404 phone_disabled while it's off (no SMS check is ever accepted),
 * working again while it's on. Withdrawals with it off and on are in payments.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { adminActions, db, setPhoneConfig, sql, type User } from "@contestly/db";
import { DEFAULT_PHONE_CONFIG, PHONE_DISABLED, publicConfigSchema } from "@contestly/shared";
import { as, makeUser, testApp } from "./harness.js";

type App = Awaited<ReturnType<typeof testApp>>["app"];
let app: App;
let admin: User, member: User;

beforeAll(async () => {
  ({ app } = await testApp());
  admin = await makeUser("phoneadmin", { adminRole: "admin" });
  member = await makeUser("phonemember");
  await setPhoneConfig(DEFAULT_PHONE_CONFIG);
});
afterAll(async () => {
  await setPhoneConfig(DEFAULT_PHONE_CONFIG);
  await app.close();
  await sql.end();
});

const put = (enabled: boolean, reason?: string) =>
  app.inject({ method: "PUT", url: "/admin/phone", headers: as(admin), payload: reason === undefined ? { enabled } : { enabled, reason } });
const configPhone = async () => publicConfigSchema.parse((await app.inject({ method: "GET", url: "/config" })).json()).phone;
const addPhone = () => app.inject({ method: "POST", url: "/me/phone", headers: as(member), payload: { idToken: "x".repeat(40) } });
const matchContacts = () => app.inject({ method: "POST", url: "/me/contacts/match", headers: as(member), payload: { hashes: ["a".repeat(64)] } });

describe("the phone config", () => {
  it("starts off, and GET /config says so", async () => {
    expect((await app.inject({ method: "GET", url: "/admin/phone", headers: as(admin) })).json()).toEqual({ enabled: false, version: 0 });
    expect(await configPhone()).toEqual({ enabled: false });
  });

  it("is admin only, needs a reason, and every save is a new version in the admin log", async () => {
    expect((await app.inject({ method: "PUT", url: "/admin/phone", headers: as(member), payload: { enabled: true, reason: "x" } })).statusCode).toBe(403);
    expect((await put(true)).statusCode).toBe(400);
    const on = await put(true, "bring the number back");
    expect([on.statusCode, on.json()]).toEqual([200, { enabled: true, version: 1 }]);
    expect(await configPhone()).toEqual({ enabled: true });
    const [logged] = await db.select().from(adminActions).where(and(eq(adminActions.action, "config.phone"), eq(adminActions.adminUserId, admin.id))).orderBy(desc(adminActions.createdAt)).limit(1);
    expect(logged).toMatchObject({ targetType: "config", targetId: "phone", reason: "bring the number back", before: { enabled: false, version: 0 }, after: { enabled: true, version: 1 } });
    expect((await put(false, "off at launch")).json()).toEqual({ enabled: false, version: 2 });
  });
});

describe("the phone routes", () => {
  it("off: adding a number and matching contacts are 404 phone_disabled; the contacts already matched stay readable", async () => {
    await setPhoneConfig(DEFAULT_PHONE_CONFIG);
    for (const res of [await addPhone(), await matchContacts()]) expect([res.statusCode, res.json().error]).toEqual([404, PHONE_DISABLED]);
    expect((await app.inject({ method: "GET", url: "/me/contacts", headers: as(member) })).statusCode).toBe(200);
  });

  it("on: they answer as before (a bad SMS token is refused for what it is, contacts are matched)", async () => {
    await setPhoneConfig({ enabled: true, version: 3 });
    try {
      expect((await addPhone()).statusCode).toBe(400);
      const matched = await matchContacts();
      expect([matched.statusCode, matched.json()]).toEqual([200, { matches: [] }]);
    } finally {
      await setPhoneConfig(DEFAULT_PHONE_CONFIG);
    }
  });
});
