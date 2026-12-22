import { describe, expect, it } from "vitest";
import { daysArg, permissionOf, planDevices, LEGACY_APP_VERSION, type Account, type OldDevice } from "../../../scripts/migrate-legacy-devices.js";

const cutoff = new Date("2026-09-23T12:00:00Z");
const recent = new Date("2026-12-10T12:00:00Z");
const older = new Date("2026-12-01T12:00:00Z");
let n = 0;
const dev = (o: Partial<OldDevice>): OldDevice => ({
  id: `old-${++n}`, user_id: "u1", token: `tok-${n}`, platform: "android", created_at: older, last_seen_at: recent,
  install_id: `inst-${n}`, app_version: "3.2.1", notification_permission: "granted", ...o,
});
const accounts = new Map<string, Account>([
  ["u1", { userId: "new-1", isBrand: false, deleted: false }],
  ["u2", { userId: "new-2", isBrand: false, deleted: false }],
  ["brand", { userId: "new-b", isBrand: true, deleted: false }],
  ["gone", { userId: "new-g", isBrand: false, deleted: true }],
]);

describe("the old app's push tokens", () => {
  it("carries a recent token onto the imported account, with its install, platform, version and permission", () => {
    const { rows, skipped } = planDevices([dev({ token: "abc", install_id: "i-1", platform: "iOS" })], accounts, [], cutoff);
    expect(rows).toEqual([{ userId: "new-1", installId: "i-1", platform: "ios", token: "abc", appVersion: "3.2.1", permission: "granted", lastSeenAt: recent, createdAt: older }]);
    expect(Object.values(skipped).every((v) => v === 0)).toBe(true);
  });

  it("leaves out guests, accounts not imported, deleted accounts, brands, stale tokens and unknown platforms", () => {
    const { rows, skipped } = planDevices([
      dev({ user_id: null }), dev({ user_id: "nobody" }), dev({ user_id: "gone" }), dev({ user_id: "brand" }),
      dev({ last_seen_at: new Date("2026-01-01T00:00:00Z") }), dev({ platform: "windows" }),
    ], accounts, [], cutoff);
    expect(rows).toHaveLength(0);
    expect(skipped).toMatchObject({ guest: 1, notImported: 1, deletedOrBrand: 2, stale: 1, platform: 1 });
  });

  it("keeps the newest row for a token, and for an account's install", () => {
    const { rows, skipped } = planDevices([
      dev({ token: "same", user_id: "u1", last_seen_at: older }), dev({ token: "same", user_id: "u2", last_seen_at: recent }),
      dev({ token: "t-old", install_id: "phone", last_seen_at: older }), dev({ token: "t-new", install_id: "phone", last_seen_at: recent }),
    ], accounts, [], cutoff);
    expect(rows.map((r) => [r.userId, r.token])).toEqual(expect.arrayContaining([["new-2", "same"], ["new-1", "t-new"]]));
    expect(rows).toHaveLength(2);
    expect(skipped.duplicateToken).toBe(2);
  });

  it("never touches a phone the new app already registered: same token, or same account and install", () => {
    const { rows, skipped } = planDevices([dev({ token: "registered" }), dev({ install_id: "kept" }), dev({})], accounts,
      [{ userId: "x", installId: "y", token: "registered" }, { userId: "new-1", installId: "kept", token: null }], cutoff);
    expect(rows).toHaveLength(1);
    expect(skipped.alreadyHere).toBe(2);
  });

  it("gives a row with no install id one of its own, and no version the legacy marker", () => {
    const { rows } = planDevices([dev({ id: "row-9", install_id: null, app_version: null })], accounts, [], cutoff);
    expect(rows[0]).toMatchObject({ installId: "legacy:row-9", appVersion: LEGACY_APP_VERSION });
  });

  it("reads the OS's answer loosely, a token with none counting as allowed", () => {
    expect(["granted", null, "", "authorized"].map(permissionOf)).toEqual(["granted", "granted", "granted", "granted"]);
    expect(["denied", "blocked"].map(permissionOf)).toEqual(["denied", "denied"]);
    expect(["prompt", "prompt-with-rationale", "default"].map(permissionOf)).toEqual(["prompt", "prompt", "prompt"]);
  });

  it("takes --days, refusing nonsense", () => {
    expect(daysArg([])).toBe(90);
    expect(daysArg(["--days=30"])).toBe(30);
    expect(() => daysArg(["--days=0"])).toThrow();
    expect(() => daysArg(["--days=soon"])).toThrow();
  });
});
