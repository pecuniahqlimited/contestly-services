/**
 * Lanes, corner discovery and the official tick (19 Dec 2026) against the real database: lanes as admin config (retire,
 * add, never remove; GET /config's offered list), a party's 0 to 3 lanes and "Something else" with the public rule (on
 * create and on edit, visibility included), the admins' suggestions list, About you's lanes question, corner search,
 * the official tick and its log, and the old app's corners import (official carried, The Arena left out).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TransactionRollbackError, and, desc, eq } from "drizzle-orm";
import { aboutConfigs, adminActions, corners, db, follows, getLanesConfig, parties, userIdentities, users, type User } from "@contestly/db";
import { LAUNCH_LANES, type AboutConfig, type LanesConfig } from "@contestly/shared";
import { write as importCorners, OFFICIAL_REASON, type Legacy } from "../../../scripts/migrate-legacy-corners.js";
import { as, hostQuestions, makeUser, tag, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let admin: User, host: User, viewer: User;
let lanesBefore: LanesConfig;
let personSetBefore: AboutConfig;

const putLanes = (lanes: { name: string; offered: boolean }[], who: User = admin, reason: string | undefined = "Lanes test") =>
  app.inject({ method: "PUT", url: "/admin/lanes", headers: as(who), payload: { lanes, reason } });
const party = (u: User, over: Record<string, unknown> = {}) => app.inject({
  method: "POST", url: "/parties", headers: as(u),
  payload: { title: `Lanes night ${tag}`, questions: hostQuestions(), maxPlayers: 4, entryKobo: 0, funding: "pooled", split: "winner", visibility: "public", lanes: ["Football"], ...over },
});
const patch = (u: User, id: string, body: Record<string, unknown>) => app.inject({ method: "PATCH", url: `/parties/${id}`, headers: as(u), payload: body });

beforeAll(async () => {
  ({ app } = await testApp());
  admin = await makeUser(`lnadmin${tag}`, { adminRole: "admin" });
  host = await makeUser(`lnhost${tag}`);
  viewer = await makeUser(`lnview${tag}`, { interests: ["Maths"] });
  lanesBefore = await getLanesConfig();
  const [person] = await db.select().from(aboutConfigs).where(eq(aboutConfigs.audience, "person")).orderBy(desc(aboutConfigs.version)).limit(1);
  personSetBefore = person.config;
});

afterAll(async () => {
  // Put the offered lanes and the person set back as this file found them, for every file after it. A lane is never
  // removed, so the ones this file added stay, retired.
  const added = (await getLanesConfig()).lanes.filter((l) => !lanesBefore.lanes.some((b) => b.name === l.name));
  await putLanes([...lanesBefore.lanes, ...added.map((l) => ({ ...l, offered: false }))], admin, "Lanes test: put back");
  await app.inject({ method: "PUT", url: "/admin/onboarding/about/person", headers: as(admin), payload: { config: personSetBefore, reason: "Lanes test: put back" } });
  await app.close();
});

describe("lanes as admin config", () => {
  it("starts as the launch list in order; GET /config carries the offered lanes", async () => {
    expect(lanesBefore.lanes.map((l) => l.name)).toEqual([...LAUNCH_LANES]);
    expect((await app.inject({ url: "/config" })).json().lanes).toEqual([...LAUNCH_LANES]);
  });

  it("admins add and retire lanes, a new version each time, logged with a reason", async () => {
    expect((await putLanes(lanesBefore.lanes, host)).statusCode).toBe(403);
    expect((await putLanes(lanesBefore.lanes, admin, "")).statusCode).toBe(400);
    const next = [...lanesBefore.lanes.map((l) => (l.name === "Hip hop" ? { ...l, offered: false } : l)), { name: "Owambe", offered: true }];
    const res = await putLanes(next);
    expect(res.statusCode).toBe(200);
    expect(res.json().version).toBe(lanesBefore.version + 1);
    const offered = (await app.inject({ url: "/config" })).json().lanes as string[];
    expect(offered).toContain("Owambe");
    expect(offered).not.toContain("Hip hop");
    const [log] = await db.select().from(adminActions).where(and(eq(adminActions.action, "config.lanes"), eq(adminActions.adminUserId, admin.id))).orderBy(desc(adminActions.createdAt)).limit(1);
    expect(log.reason).toBe("Lanes test");
  });

  it("a lane is never removed (retire it instead); none twice; at least one offered", async () => {
    const now = (await getLanesConfig()).lanes;
    const res = await putLanes(now.filter((l) => l.name !== "Maths"));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "lane_removed", details: { lane: "Maths" } });
    expect((await putLanes([...now, { name: "maths", offered: true }])).statusCode).toBe(400);
    expect((await putLanes(now.map((l) => ({ ...l, offered: false })))).statusCode).toBe(400);
  });

  it("people pick offered lanes only, at most as many as are offered", async () => {
    const me = (interests: string[]) => app.inject({ method: "POST", url: "/me", headers: as(viewer), payload: { displayName: "Viewer", handle: viewer.handle, interests } });
    expect((await me(["Owambe", "maths"])).json().interests).toEqual(["Owambe", "Maths"]);
    expect((await me(["Hip hop"])).json()).toMatchObject({ error: "lane_not_offered", details: { lane: "Hip hop" } });
    expect((await me(["Maths", "Maths"])).json().error).toBe("lane_twice");
    expect((await me(["Maths"])).json().interests).toEqual(["Maths"]);
  });
});

describe("a party's lanes", () => {
  it("0 to 3 offered lanes, none twice, spelled as the config spells them", async () => {
    const made = await party(host, { lanes: ["football", "Owambe", "Maths"] });
    expect(made.statusCode).toBe(201);
    expect(made.json().lanes).toEqual(["Football", "Owambe", "Maths"]);
    expect((await party(host, { lanes: ["Football", "Maths", "Tech", "Food"] })).statusCode).toBe(400);
    expect((await party(host, { lanes: ["Hip hop"] })).json()).toMatchObject({ error: "lane_not_offered", details: { lane: "Hip hop" } });
    expect((await party(host, { lanes: ["Maths", "maths"] })).json().error).toBe("lane_twice");
  });

  it("a public party needs a lane or a 'Something else'; a private one may have neither", async () => {
    expect((await party(host, { lanes: [] })).json().error).toBe("lanes_required");
    expect((await party(host, { lanes: [], visibility: "private" })).statusCode).toBe(201);
    const other = await party(host, { lanes: [], laneOther: "  Owambe   gist " });
    expect(other.statusCode).toBe(201);
    expect(other.json().lanes).toEqual([]);
    expect(other.json()).not.toHaveProperty("laneOther");
    const [row] = await db.select().from(parties).where(eq(parties.id, other.json().id));
    expect(row.laneOther).toBe("Owambe gist");
  });

  it("'Something else' goes through the name filter and is shown to admins only", async () => {
    const refused = await party(host, { lanes: [], laneOther: "omo ale" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ error: "name_not_allowed", details: { field: "laneOther" } });
    const masked = await party(host, { lanes: [], laneOther: "fuck this traffic" });
    const [maskedRow] = await db.select().from(parties).where(eq(parties.id, masked.json().id));
    expect(maskedRow.laneOther).toBe("f*** this traffic");
    const made = await party(host, { lanes: ["Maths"], laneOther: "Pidgin proverbs" });
    const id = made.json().id;
    expect((await app.inject({ url: `/parties/${id}`, headers: as(viewer) })).json()).not.toHaveProperty("laneOther");
    expect((await app.inject({ url: `/admin/parties/${id}`, headers: as(admin) })).json().party).toMatchObject({ lanes: ["Maths"], laneOther: "Pidgin proverbs" });
  });

  it("PATCH changes them with the same rules, visibility included", async () => {
    const id = (await party(host, { lanes: [], visibility: "private" })).json().id;
    // Going public needs a lane or a "Something else".
    expect((await patch(host, id, { visibility: "public" })).json().error).toBe("lanes_required");
    const pub = await patch(host, id, { visibility: "public", lanes: ["Tech", "Food"] });
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toMatchObject({ lanes: ["Tech", "Food"], visibility: "public" });
    expect((await patch(host, id, { lanes: [] })).json().error).toBe("lanes_required");
    expect((await patch(host, id, { lanes: [], laneOther: "Lagos traffic" })).json().lanes).toEqual([]);
    expect((await patch(host, id, { laneOther: null })).json().error).toBe("lanes_required");
    expect((await patch(host, id, { lanes: ["Hip hop"] })).json().error).toBe("lane_not_offered");
    // Back to private: no lane needed.
    expect((await patch(host, id, { visibility: "private", laneOther: null })).json()).toMatchObject({ lanes: [], visibility: "private" });
    expect((await patch(viewer, id, { lanes: ["Maths"] })).statusCode).toBe(403);
    expect((await app.inject({ url: `/parties/${id}` })).json()).toMatchObject({ lanes: [], visibility: "private" });
  });

  it("a party's summary in the Parties tab carries its lanes", async () => {
    const id = (await party(host, { lanes: ["Geography", "History"] })).json().id;
    const card = ((await app.inject({ url: "/parties", headers: as(viewer) })).json() as { id: string; lanes: string[] }[]).find((p) => p.id === id);
    expect(card?.lanes).toEqual(["Geography", "History"]);
  });
});

describe("GET /admin/lanes/suggestions", () => {
  it("lists 'Something else' texts from the last 90 days with counts, folded, admins only", async () => {
    const word = `Zobo${tag}`;
    await party(host, { lanes: [], laneOther: `${word} tasting` });
    await party(host, { lanes: [], laneOther: `${word.toLowerCase()}   TASTING` });
    const [old] = await db.insert(parties).values({ createdByUserId: host.id, title: "Old", lanes: [], laneOther: `${word} old`, maxPlayers: 4, funding: "pooled", split: [100], startsAt: new Date(), createdAt: new Date(Date.now() - 91 * 86_400_000) }).returning();
    expect(old.laneOther).toBe(`${word} old`);
    expect((await app.inject({ url: "/admin/lanes/suggestions", headers: as(host) })).statusCode).toBe(403);
    const res = (await app.inject({ url: "/admin/lanes/suggestions", headers: as(admin) })).json();
    expect(res.days).toBe(90);
    const mine = (res.suggestions as { text: string; count: number }[]).filter((s) => s.text.toLowerCase().startsWith(word.toLowerCase()));
    expect(mine).toHaveLength(1);
    expect(mine[0].count).toBe(2);
  });
});

describe("About you's lanes question", () => {
  /** The person set as this file found it, without "Hip hop" (retired above), so an admin save of it stands. */
  const offeredOnly = () => ({ questions: personSetBefore.questions.map((q) => ({ ...q, options: q.options.map((o) => ({ ...o, lanes: o.lanes?.filter((l) => l !== "Hip hop") })) })) });
  const current = async () => (await app.inject({ url: "/onboarding/about?audience=person" })).json();
  const answer = (u: User, version: number, answers: Record<string, string[]>) =>
    app.inject({ method: "PATCH", url: "/me/onboarding", headers: as(u), payload: { about: { version, answers } } });

  it("is in the person set right after Saturday night, and lists the offered lanes", async () => {
    const set = await current();
    const ids = set.config.questions.map((q: { id: string }) => q.id);
    expect(ids.slice(0, 3)).toEqual(["saturday", "lanes", "rather"]);
    expect(set.config.questions[1]).toMatchObject({ prompt: "Pick your lanes", hint: "Pick what you're into", kind: "lanes", min: 1, options: [] });
    expect(set.lanes).toEqual((await app.inject({ url: "/config" })).json().lanes);
    // Brands' set has none.
    const brand = (await app.inject({ url: "/onboarding/about?audience=brand" })).json();
    expect(brand.config.questions.some((q: { kind: string }) => q.kind === "lanes")).toBe(false);
  });

  it("once answered, a person's lanes are exactly what they picked there", async () => {
    const u = await makeUser(`lnabout${tag}`);
    const { version } = await current();
    // Saturday's options add Football and Afrobeats/Hip hop; only the lanes question counts.
    const res = await answer(u, version, { saturday: ["match", "afrobeats"], lanes: ["maths", "Owambe"], rather: ["beat"] });
    expect(res.statusCode).toBe(200);
    expect(res.json().lanes).toEqual(["Maths", "Owambe"]);
    expect((await answer(u, version, { saturday: ["match"], lanes: [], rather: ["beat"] })).json().error).toBe("invalid_answers");
    expect((await answer(u, version, { saturday: ["match"], lanes: ["Hip hop"], rather: ["beat"] })).json()).toMatchObject({ error: "invalid_answers", details: [{ questionId: "lanes", problem: "unknown_option" }] });
  });

  it("someone who answered before it isn't asked again; Me's edit starts from their lanes and saves exactly the picks", async () => {
    const u = await makeUser(`lnold${tag}`);
    // Version 1 (no lanes question), as people who signed up before it answered.
    expect((await answer(u, 1, { saturday: ["match"], rather: ["beat"] })).json().lanes).toEqual(["Football"]);
    const me = (await app.inject({ url: "/me/onboarding", headers: as(u) })).json();
    expect(me.hasNewQuestions).toBe(false);
    expect(me.prefill).toMatchObject({ saturday: ["match"], lanes: ["Football"], rather: ["beat"] });
    const edited = await answer(u, me.current.version, { ...me.prefill, lanes: ["Football", "Tech"] });
    expect(edited.json().lanes).toEqual(["Football", "Tech"]);
    expect((await app.inject({ url: "/me/onboarding", headers: as(u) })).json().prefill.lanes).toEqual(["Football", "Tech"]);
  });

  it("a set without one works as before: the options' lanes", async () => {
    const without = { questions: offeredOnly().questions.filter((q) => q.kind !== "lanes") };
    const saved = await app.inject({ method: "PUT", url: "/admin/onboarding/about/person", headers: as(admin), payload: { config: without, reason: "Lanes test: no lanes question" } });
    expect(saved.statusCode).toBe(200);
    const u = await makeUser(`lnnone${tag}`);
    expect((await answer(u, saved.json().version, { saturday: ["match", "cooking"], rather: ["host"] })).json().lanes).toEqual(["Football", "Food"]);
  });

  it("an admin's set names offered lanes only, and can move the lanes question", async () => {
    const bad = { questions: [{ ...personSetBefore.questions[0], options: personSetBefore.questions[0].options.map((o, i) => (i ? o : { ...o, lanes: ["Hip hop"] })) }] };
    const refused = await app.inject({ method: "PUT", url: "/admin/onboarding/about/person", headers: as(admin), payload: { config: bad, reason: "Lanes test: retired lane" } });
    expect(refused.json()).toMatchObject({ error: "lane_not_offered", details: { lane: "Hip hop" } });
    const lanesQ = personSetBefore.questions.find((q) => q.kind === "lanes")!;
    const moved = { questions: [lanesQ, ...offeredOnly().questions.filter((q) => q.kind !== "lanes")] };
    const saved = await app.inject({ method: "PUT", url: "/admin/onboarding/about/person", headers: as(admin), payload: { config: moved, reason: "Lanes test: lanes first" } });
    expect(saved.json().config.questions[0].kind).toBe("lanes");
  });
});

describe("corner search and the official tick", () => {
  /** Corners named so a search for the run's tag finds only these. */
  const prefix = `Q${tag}`;
  let owners: User[] = [];
  const corner = async (name: string, o: Partial<typeof corners.$inferInsert> = {}, ownerExtra: Partial<typeof users.$inferInsert> = {}) => {
    const owner = await makeUser(`ln${owners.length}${randomUUID().slice(0, 4)}`, ownerExtra);
    owners.push(owner);
    const [c] = await db.insert(corners).values({ ownerUserId: owner.id, name: `${prefix} ${name}`, status: "unlocked", unlockedAt: new Date(), ...o }).returning();
    return c;
  };
  const followers = async (cornerId: string, n: number) => {
    for (let i = 0; i < n; i++) await db.insert(follows).values({ cornerId, followerId: (await makeUser(`lnf${randomUUID().slice(0, 6)}`)).id });
  };
  const search = async (query: string, who?: User) => (await app.inject({ url: `/corners?${query}`, headers: who ? as(who) : {} })).json();
  const names = (r: { corners: { corner: { name: string } }[] }) => r.corners.map((x) => x.corner.name.slice(prefix.length + 1));
  let official: string, inLane: string, popular: string;

  beforeAll(async () => {
    official = (await corner("Official", { official: true, lane: "Food" })).id;
    inLane = (await corner("Lane", { lane: "Maths" })).id;
    popular = (await corner("Popular", { lane: "Food" })).id;
    await followers(popular, 3);
    const quiet = await corner("Quiet", { lane: "Food" });
    await followers(quiet.id, 1);
    // Never shown: locked, revoked, archived, a banned owner, a sim's (to a real viewer).
    await corner("Locked", { status: "locked", unlockedAt: null });
    await corner("Revoked", { status: "revoked" });
    await corner("Archived", { archivedAt: new Date() });
    await corner("Banned", {}, { bannedAt: new Date() });
    await corner("Sim", { isSim: true }, { isSim: true });
  });

  it("matches the start of the name or a word of it, or the owner's handle; official first, then your lanes, then most followed", async () => {
    const all = await search(`q=${prefix}`, viewer);
    expect(names(all)).toEqual(["Official", "Lane", "Popular", "Quiet"]);
    expect(all.corners.map((x: { reason: string }) => x.reason)).toEqual(["official", "your_lane", "popular", "popular"]);
    expect(all.corners[0].corner).toMatchObject({ official: true, lane: "Food" });
    expect(all.cursor).toBeNull();
    // A word inside the name, folded.
    expect(names(await search(`q=${prefix.toLowerCase()} popul`, viewer))).toEqual(["Popular"]);
    expect(names(await search("q=popular", viewer))).toContain("Popular");
    // The owner's handle.
    const [owner] = await db.select({ handle: users.handle }).from(users).innerJoin(corners, eq(corners.ownerUserId, users.id)).where(eq(corners.id, inLane));
    expect((await search(`q=${owner.handle}`, viewer)).corners.map((x: { corner: { id: string } }) => x.corner.id)).toEqual([inLane]);
    // Signed out: no lanes of their own.
    expect(names(await search(`q=${prefix}`))).toEqual(["Official", "Popular", "Quiet", "Lane"]);
  });

  it("filters by lane", async () => {
    expect(names(await search(`q=${prefix}&lane=food`, viewer))).toEqual(["Official", "Popular", "Quiet"]);
    expect(names(await search(`q=${prefix}&lane=Maths`, viewer))).toEqual(["Lane"]);
  });

  it("pages 20 at a time", async () => {
    const many = `P${tag}`;
    for (let i = 0; i < 22; i++) {
      const owner = await makeUser(`lnp${i}${randomUUID().slice(0, 4)}`);
      await db.insert(corners).values({ ownerUserId: owner.id, name: `${many} ${String(i).padStart(2, "0")}`, status: "unlocked", unlockedAt: new Date(Date.now() - (22 - i) * 1000) });
    }
    const first = await search(`q=${many}`, viewer);
    expect(first.corners).toHaveLength(20);
    expect(first.cursor).toBe("20");
    const second = await search(`q=${many}&cursor=${first.cursor}`, viewer);
    expect(second.corners).toHaveLength(2);
    expect(second.cursor).toBeNull();
    const seen = [...first.corners, ...second.corners].map((x: { corner: { id: string } }) => x.corner.id);
    expect(new Set(seen).size).toBe(22);
  });

  it("an admin sets the tick with a reason, logged; it's on every corner shape and pinned first in suggestions, followed or not", async () => {
    const put = (who: User, body: Record<string, unknown>) => app.inject({ method: "PUT", url: `/admin/corners/${inLane}/official`, headers: as(who), payload: body });
    expect((await put(host, { official: true, reason: "Verified partner" })).statusCode).toBe(403);
    expect((await put(admin, { official: true })).statusCode).toBe(400);
    const res = await put(admin, { official: true, reason: "Verified partner" });
    expect(res.json()).toEqual({ cornerId: inLane, official: true });
    const [log] = await db.select().from(adminActions).where(and(eq(adminActions.action, "corner.official"), eq(adminActions.targetId, inLane)));
    expect(log).toMatchObject({ adminUserId: admin.id, reason: "Verified partner", before: { official: false }, after: { official: true } });

    // Every shape carries it: the page, follows, a host's corner on their party.
    await db.insert(follows).values({ cornerId: inLane, followerId: viewer.id });
    expect((await app.inject({ url: `/corners/${inLane}` })).json().corner.official).toBe(true);
    const mine = (await app.inject({ url: "/me/follows", headers: as(viewer) })).json() as { corner: { id: string; official: boolean } }[];
    expect(mine.find((f) => f.corner.id === inLane)?.corner.official).toBe(true);
    const [owner] = await db.select().from(users).innerJoin(corners, eq(corners.ownerUserId, users.id)).where(eq(corners.id, inLane));
    const pid = (await party(owner.users)).json().id;
    expect((await app.inject({ url: `/parties/${pid}`, headers: as(viewer) })).json().hostCorner).toMatchObject({ id: inLane, official: true, following: true });

    // Suggested: official corners first, the followed one too.
    const suggested = (await app.inject({ url: "/corners/suggested?limit=30", headers: as(viewer) })).json().corners as { corner: { id: string; official: boolean }; reason: string; following: boolean }[];
    const firstNonOfficial = suggested.findIndex((s) => !s.corner.official);
    expect(suggested.slice(0, firstNonOfficial === -1 ? undefined : firstNonOfficial).map((s) => s.corner.id)).toEqual(expect.arrayContaining([official, inLane]));
    expect(suggested.find((s) => s.corner.id === inLane)).toMatchObject({ reason: "official", following: true });

    // Off again, logged; the same value twice changes and logs nothing.
    await put(admin, { official: false, reason: "Partnership ended" });
    await put(admin, { official: false, reason: "Again" });
    const logs = await db.select().from(adminActions).where(and(eq(adminActions.action, "corner.official"), eq(adminActions.targetId, inLane)));
    expect(logs.map((l) => l.reason).sort()).toEqual(["Partnership ended", "Verified partner"]);
    expect(names(await search(`q=${prefix}`, viewer))[0]).toBe("Official");
  });
});

describe("the old app's corners import", () => {
  it("carries is_official as the tick, logged with its reason, and leaves The Arena out", async () => {
    const people = await Promise.all(["lio", "lia", "lin", "lif"].map((n) => makeUser(`${n}${tag}`)));
    const oldId = () => randomUUID();
    const old = people.map((u) => ({ u, old: oldId() }));
    let report = "", officialRow: typeof corners.$inferSelect | undefined, arenaRow: unknown, plainRow: typeof corners.$inferSelect | undefined, log: unknown;
    const [o, a, n, f] = old;
    const ids = { official: randomUUID(), arena: randomUUID(), plain: randomUUID() };
    const at = new Date("2026-06-01T10:00:00Z");
    const legacy: Legacy = {
      name: "legacy_test",
      cornersRows: [
        { id: ids.official, slug: "naija-official", owner_id: o.old, display_name: "Naija Official", lane: "football and music", bio: null, accent: "#0B64FC", is_official: true, created_at: at },
        { id: ids.arena, slug: "arena", owner_id: a.old, display_name: "The Arena", lane: null, bio: null, accent: null, is_official: true, created_at: at },
        { id: ids.plain, slug: "plain", owner_id: n.old, display_name: "Plain corner", lane: "Owambe nights", bio: null, accent: null, is_official: false, created_at: at },
      ],
      followRows: [{ corner_id: ids.arena, user_id: f.old, created_at: at, muted: false }, { corner_id: ids.plain, user_id: f.old, created_at: at, muted: false }],
      postRows: [{ id: randomUUID(), corner_id: ids.arena, author_id: a.old, body: "Payout Challenge is live", created_at: at, hidden_at: null }],
      reactionRows: [],
    };
    await db.transaction(async (tx) => {
      await tx.insert(userIdentities).values(old.map(({ u, old: externalId }) => ({ userId: u.id, provider: "supabase", externalId })));
      report = await importCorners(tx, legacy);
      [officialRow] = await tx.select().from(corners).where(eq(corners.id, ids.official));
      [arenaRow] = await tx.select().from(corners).where(eq(corners.id, ids.arena));
      [plainRow] = await tx.select().from(corners).where(eq(corners.id, ids.plain));
      [log] = await tx.select().from(adminActions).where(and(eq(adminActions.action, "corner.official"), eq(adminActions.targetId, ids.official)));
      tx.rollback();
    }).catch((e) => { if (!(e instanceof TransactionRollbackError)) throw e; });
    expect(officialRow).toMatchObject({ official: true, status: "unlocked", lane: "Football" });
    expect(plainRow).toMatchObject({ official: false, lane: "Owambe" });
    expect(log).toMatchObject({ reason: OFFICIAL_REASON, before: { official: false }, after: { official: true } });
    expect(OFFICIAL_REASON).toBe("official in the current app");
    expect(arenaRow).toBeUndefined();
    expect(report).toMatch(/not carried: "arena" \(The Arena: the retired Payout Challenge's corner\), with its 1 follows and 1 posts/);
    expect(report).toMatch(/1 official/);
  });
});
