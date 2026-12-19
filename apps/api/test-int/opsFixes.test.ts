/**
 * Ops fixes (Dec 2026) against the real database: why a party was cancelled reaches the party detail, the admin views
 * and a party_cancelled nudge for everyone seated (and the host when it wasn't theirs); a moved start tells everyone
 * seated (party_rescheduled), quiet hours aside within the hour; start now (allowed, each refusal, the start job moved,
 * a second tap the same) and the lock after it (every change refused, cancel still allowed); the host's lobby tools; the fill prompt once per start; the admin's party config.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  adminActions, db, deliverDueNudges, partyQuestions, emitFillPrompt, getPartyConfig, messagesPage, nudges, parties, partyThreadId, setPartyConfig, sql, takeSeat,
  type DeliveryDeps, type NudgeKind, type Party, type PushSender, type User,
} from "@contestly/db";
import { PARTY_EVENTS_CHANNEL, partyQueue } from "@contestly/queue";
import { hostLobbySchema, startNowResponseSchema } from "@contestly/shared";
import { startOrCancel, type StartDeps } from "../../worker/src/partyStart.js";
import { valkey } from "../src/redis.js";
import { as, giveSet, hostQuestions, makeUser, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let n = 0;
const person = (extra: Parameters<typeof makeUser>[1] = {}) => makeUser(`ops${++n}`, extra);
const MIN = 60_000;
const inMinutes = (m: number) => new Date(Date.now() + m * MIN);
const startDeps: StartDeps = { emit: async () => undefined, publishLine: async () => undefined, queueWatchdog: async () => undefined };

async function party(host: User, opts: { startsAt?: Date; players?: User[]; maxPlayers?: number; set?: boolean; status?: "open" | "live" } = {}): Promise<Party> {
  const [p] = await db.insert(parties).values({
    createdByUserId: host.id, title: `Ops ${++n}`, lanes: ["General knowledge"], entryKobo: 0, maxPlayers: opts.maxPlayers ?? 5,
    funding: "pooled", split: [100], status: opts.status ?? "open", startsAt: opts.startsAt ?? inMinutes(60),
  }).returning();
  for (const u of opts.players ?? []) await db.transaction((tx) => takeSeat(tx, p, u.id, 0));
  return opts.set === false ? p : giveSet(p);
}
const rowOf = async (id: string) => (await db.select().from(parties).where(eq(parties.id, id)))[0];
const nudgesOf = (u: User, kind: NudgeKind) => db.select().from(nudges).where(and(eq(nudges.userId, u.id), eq(nudges.kind, kind)));
const startNow = (u: User, id: string) => app.inject({ method: "POST", url: `/parties/${id}/start-now`, headers: as(u) });
async function listen() {
  const sub = valkey().duplicate();
  const heard: any[] = [];
  await sub.subscribe(PARTY_EVENTS_CHANNEL);
  sub.on("message", (_c, m) => heard.push(JSON.parse(m)));
  return { heard, stop: () => sub.quit() };
}

beforeAll(async () => { ({ app } = await testApp()); });
afterAll(async () => {
  await app.close();
  await sql.end();
});

describe("why a party was cancelled", () => {
  it("too few at the start: the counts on the party, its detail and the admin view; every seat and the host told, in the right words", async () => {
    const { minPlayers } = await getPartyConfig();
    const [host, ada] = [await person(), await person()];
    const p = await party(host, { players: [ada], startsAt: new Date(Date.now() - 1000) });
    expect(await startOrCancel(startDeps, p.id)).toBe("cancelled");
    expect(await rowOf(p.id)).toMatchObject({ cancelCode: "not_enough_players", cancelCounts: { joined: 1, needed: minPlayers } });

    const detail = (await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(ada) })).json();
    expect(detail.cancellation).toEqual({ reason: "not_enough_players", by: "system", joined: 1, needed: minPlayers });
    expect(detail).not.toHaveProperty("cancelReason");
    expect(detail.hostLobby).toBeNull();

    const [toAda] = await nudgesOf(ada, "party_cancelled");
    expect(toAda.body).toBe(`1 of the ${minPlayers} players it needed joined. Find another party to play.`);
    const [toHost] = await nudgesOf(host, "party_cancelled");
    expect(toHost.body).toBe(`1 of the ${minPlayers} players it needed joined. Reschedule it or start a new one.`);

    const admin = await person({ adminRole: "admin" });
    const view = (await app.inject({ method: "GET", url: `/admin/parties/${p.id}`, headers: as(admin) })).json();
    expect(view.party.cancellation).toMatchObject({ reason: "not_enough_players", joined: 1 });
  });

  it("the host's cancel: the reason, their note kept for admins only, the players told and the host not", async () => {
    const [host, ada] = [await person(), await person()];
    const p = await party(host, { players: [ada] });
    expect((await app.inject({ method: "POST", url: `/parties/${p.id}/cancel`, headers: as(host), payload: { reason: "rain" } })).statusCode).toBe(200);
    const detail = (await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(ada) })).json();
    expect(detail.cancellation).toMatchObject({ reason: "host_cancelled", by: "host" });
    expect(JSON.stringify(detail)).not.toContain("rain");
    expect(await nudgesOf(ada, "party_cancelled")).toHaveLength(1);
    expect(await nudgesOf(host, "party_cancelled")).toHaveLength(0);
    const admin = await person({ adminRole: "admin" });
    expect((await app.inject({ method: "GET", url: `/admin/parties/${p.id}`, headers: as(admin) })).json().party.cancelNote).toBe("rain");
  });
});

describe("a moved start", () => {
  it("tells everyone seated the new time, once per start; a newer move withdraws the older one", async () => {
    const [host, ada, kemi] = [await person(), await person({ timeZone: "Africa/Lagos" }), await person()];
    const p = await party(host, { players: [ada, kemi] });
    const first = inMinutes(180);
    expect((await app.inject({ method: "PATCH", url: `/parties/${p.id}`, headers: as(host), payload: { startsAt: first.toISOString() } })).statusCode).toBe(200);
    const [r] = await nudgesOf(ada, "party_rescheduled");
    expect(r.title).toBe(`${p.title} has a new start time`);
    expect(r.body).toMatch(/^It now starts \w{3} \d{1,2} \w{3} at \d{1,2}:\d{2} [ap]m\.$/);
    expect(await nudgesOf(kemi, "party_rescheduled")).toHaveLength(1);
    expect(await nudgesOf(host, "party_rescheduled")).toHaveLength(0);

    await app.inject({ method: "PATCH", url: `/parties/${p.id}`, headers: as(host), payload: { startsAt: inMinutes(240).toISOString() } });
    const out = await deliverDueNudges(world());
    const mine = out.filter((o) => o.userId === ada.id && o.kind === "party_rescheduled").map((o) => o.status).sort();
    expect(mine).toEqual(["skipped", "withdrawn"]); // no device: the newest is skipped (no_device); the first is withdrawn
  });

  it("quiet hours hold it back, except within the hour before the new start", async () => {
    const zone = quietZoneNow();
    const [host, far, near] = [await person(), await person({ timeZone: zone }), await person({ timeZone: zone })];
    const later = await party(host, { players: [far] });
    const soon = await party(host, { players: [near] });
    await app.inject({ method: "PATCH", url: `/parties/${later.id}`, headers: as(host), payload: { startsAt: inMinutes(300).toISOString() } });
    await app.inject({ method: "PATCH", url: `/parties/${soon.id}`, headers: as(host), payload: { startsAt: inMinutes(30).toISOString() } });
    const out = await deliverDueNudges(world());
    expect(out.find((o) => o.userId === far.id)?.skipReason).toBe("quiet_hours");
    expect(out.find((o) => o.userId === near.id)?.skipReason).toBe("no_device"); // past quiet hours, to the devices (none here)
  });
});

describe("start now", () => {
  it("moves the start to the countdown, the start job with it; the chat, the room and every seat hear it; a second tap is the same", async () => {
    const cfg = await getPartyConfig();
    const [host, ada, kemi] = [await person(), await person(), await person()];
    const p = await party(host, { players: [ada, kemi] });
    const room = await listen();
    const before = Date.now();
    const res = await startNow(host, p.id);
    expect(res.statusCode, res.body).toBe(200);
    const body = startNowResponseSchema.parse(res.json());
    expect(body.replayed).toBe(false);
    const at = new Date(body.startsAt).getTime();
    expect(at).toBeGreaterThanOrEqual(before + cfg.startNowCountdownSeconds * 1000);
    expect(at).toBeLessThan(before + cfg.startNowCountdownSeconds * 1000 + 10_000);
    expect((await rowOf(p.id)).startsAt.toISOString()).toBe(body.startsAt);
    const job = await partyQueue().getJob(`start-${p.id}`);
    expect(job!.timestamp + job!.opts.delay!).toBeLessThan(Date.now() + (cfg.startNowCountdownSeconds + 5) * 1000);
    const page = await messagesPage(await partyThreadId(db, p.id), { limit: 10 });
    expect(page.messages.map((m) => m.text)).toContain("The host is starting the party in 1 min.");
    await expect.poll(() => room.heard.find((e) => e.partyId === p.id)).toEqual({ partyId: p.id, status: "edited", seats: { taken: 2, max: 5 } });
    await room.stop();
    const [toAda] = await nudgesOf(ada, "party_rescheduled");
    expect(toAda.title).toBe(`${p.title} is starting in 1 min`);

    const again = startNowResponseSchema.parse((await startNow(host, p.id)).json());
    expect(again).toEqual({ startsAt: body.startsAt, replayed: true });
    expect(await nudgesOf(ada, "party_rescheduled")).toHaveLength(1);
  });

  it("refuses too few players (with the counts), a short set, a closed party and anyone off the host's team", async () => {
    const { minPlayers } = await getPartyConfig();
    const [host, ada, kemi, stranger] = [await person(), await person(), await person(), await person()];
    const lonely = await party(host, { players: [ada] });
    const r1 = await startNow(host, lonely.id);
    expect([r1.statusCode, r1.json().error, r1.json().details]).toEqual([409, "not_enough_players", { joined: 1, needed: minPlayers }]);
    const short = await party(host, { players: [ada, kemi], set: false });
    expect((await startNow(host, short.id)).json().error).toBe("unplayable_set");
    const live = await party(host, { players: [ada, kemi], status: "live" });
    expect((await startNow(host, live.id)).json().error).toBe("party_not_open");
    const ok = await party(host, { players: [ada, kemi] });
    const r4 = await startNow(stranger, ok.id);
    expect([r4.statusCode, r4.json().error]).toEqual([403, "host_team_only"]);
    expect((await startNow(ada, ok.id)).statusCode).toBe(403);
  });

  it("the host's lobby says whether it can start and when the fill card shows; nobody else sees it", async () => {
    const [host, ada, kemi] = [await person(), await person(), await person()];
    const p = await party(host, { players: [ada] });
    const asHost = hostLobbySchema.parse((await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(host) })).json().hostLobby);
    expect(asHost).toMatchObject({ joined: 1, maxPlayers: 5, startNow: { allowed: false, refusal: "not_enough_players" } });
    expect(new Date(asHost.fillPromptAt!).getTime()).toBe(p.startsAt.getTime() - (await getPartyConfig()).fillPromptMinutes * MIN);
    const forAda = (await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(ada) })).json();
    expect(forAda.hostLobby).toBeNull();
    // The server's clock rides along, so the app counts down in server time.
    expect(Math.abs(Date.parse(forAda.serverNow) - Date.now())).toBeLessThan(5_000);
    await db.transaction((tx) => takeSeat(tx, p, kemi.id, 0));
    expect((await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(host) })).json().hostLobby.startNow).toEqual({ allowed: true, refusal: null });
  });
});

describe("locked once Start now ran, or inside the leave lock", () => {
  /** Every change the host's team can make: each must answer 409 party_starting. */
  async function changes(host: User, p: Party) {
    const qs = await db.select({ id: partyQuestions.id }).from(partyQuestions).where(eq(partyQuestions.partyId, p.id)).orderBy(partyQuestions.idx);
    const [q] = hostQuestions(1, "Late");
    // The order lists the set as it stands (an add before it would leave one out): reorder, then add, edit, remove.
    return {
      reorder: await app.inject({ method: "PUT", url: `/parties/${p.id}/questions/order`, headers: as(host), payload: { ids: qs.map((x) => x.id).reverse() } }),
      add: await app.inject({ method: "POST", url: `/parties/${p.id}/questions`, headers: as(host), payload: q }),
      edit: await app.inject({ method: "PUT", url: `/parties/${p.id}/questions/${qs[0].id}`, headers: as(host), payload: q }),
      remove: await app.inject({ method: "DELETE", url: `/parties/${p.id}/questions/${qs[0].id}`, headers: as(host) }),
      seats: await app.inject({ method: "PATCH", url: `/parties/${p.id}`, headers: as(host), payload: { maxPlayers: 6 } }),
      start: await app.inject({ method: "PATCH", url: `/parties/${p.id}`, headers: as(host), payload: { startsAt: inMinutes(120).toISOString() } }),
    };
  }
  const refusals = (r: Record<string, { statusCode: number; json(): any }>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, `${v.statusCode} ${v.json().error}`]));
  const allStarting = { reorder: "409 party_starting", add: "409 party_starting", edit: "409 party_starting", remove: "409 party_starting", seats: "409 party_starting", start: "409 party_starting" };

  it("after Start now: questions, seats and the start are refused; the lobby says changes are closed; cancel still works", async () => {
    const [host, ada, kemi] = [await person(), await person(), await person()];
    const p = await party(host, { players: [ada, kemi], set: false }).then((x) => giveSet(x, 4));
    expect((await startNow(host, p.id)).statusCode).toBe(200);
    expect((await rowOf(p.id)).startNowAt).toBeInstanceOf(Date);
    expect(refusals(await changes(host, p))).toEqual(allStarting);
    expect((await rowOf(p.id)).questionCount).toBe(4);
    const lobby = (await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(host) })).json().hostLobby;
    expect(new Date(lobby.changesCloseAt).getTime()).toBeLessThanOrEqual(Date.now());
    expect((await app.inject({ method: "POST", url: `/parties/${p.id}/cancel`, headers: as(host) })).statusCode).toBe(200);
  });

  it("inside the leave lock, without Start now: the same refusals", async () => {
    const [host, ada] = [await person(), await person()];
    const p = await party(host, { players: [ada], set: false, startsAt: inMinutes(1.5) }).then((x) => giveSet(x, 4));
    expect(refusals(await changes(host, p))).toEqual(allStarting);
  });

  it("before either, every change goes through", async () => {
    const [host, ada] = [await person(), await person()];
    const p = await party(host, { players: [ada], set: false }).then((x) => giveSet(x, 4));
    const ok = Object.values(await changes(host, p)).map((r) => r.statusCode);
    expect(ok.every((c) => c >= 200 && c < 300), JSON.stringify(ok)).toBe(true);
  });
});

describe("the fill prompt", () => {
  it("tells the host once per start, only with seats empty and outside the leave lock", async () => {
    const [host, ada, kemi] = [await person(), await person(), await person()];
    const p = await party(host, { players: [ada, kemi], startsAt: inMinutes(4.5) });
    const full = await party(host, { players: [ada, kemi], maxPlayers: 2, startsAt: inMinutes(4.5) });
    const locked = await party(host, { players: [ada], startsAt: inMinutes(1.5) });
    const far = await party(host, { players: [ada], startsAt: inMinutes(20) });
    await emitFillPrompt();
    await emitFillPrompt();
    const mine = (await nudgesOf(host, "party_fill_prompt")).filter((r) => [p.id, full.id, locked.id, far.id].includes(r.refId!));
    expect(mine.map((r) => r.refId)).toEqual([p.id]);
    expect(mine[0].title).toBe(`2 of 5 players are in for ${p.title}`);
    expect(mine[0].body).toContain("Start with 2");
  });
});

describe("the admin's party config", () => {
  it("reads and changes start now's countdown and the fill prompt, logged with a reason", async () => {
    const admin = await person({ adminRole: "admin" });
    const before = await getPartyConfig();
    try {
      const got = (await app.inject({ method: "GET", url: "/admin/party-config", headers: as(admin) })).json();
      expect(got.config).toMatchObject({ startNowCountdownSeconds: before.startNowCountdownSeconds, fillPromptMinutes: before.fillPromptMinutes });
      expect(got.config).not.toHaveProperty("limits");
      const res = await app.inject({ method: "PUT", url: "/admin/party-config", headers: as(admin), payload: { config: { startNowCountdownSeconds: 30, fillPromptMinutes: 8 }, reason: "ops test" } });
      expect(res.statusCode, res.body).toBe(200);
      expect(await getPartyConfig()).toMatchObject({ startNowCountdownSeconds: 30, fillPromptMinutes: 8, limits: before.limits, minPlayers: before.minPlayers });
      const [log] = await db.select().from(adminActions).where(and(eq(adminActions.adminUserId, admin.id), eq(adminActions.action, "config.party")));
      expect(log.reason).toBe("ops test");
      expect((await app.inject({ method: "PUT", url: "/admin/party-config", headers: as(admin), payload: { config: { fillPromptMinutes: 1 }, reason: "x" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/admin/party-config", headers: as(await person()) })).statusCode).toBe(403);
    } finally {
      await setPartyConfig(before);
    }
  });
});

/** A delivery world with no devices and the app closed: what the decision was is all these tests read. */
function world(): DeliveryDeps {
  const push: PushSender = { name: "test", send: async () => ({ ok: true }) };
  return { push, connected: async () => false, banner: async () => false, inPartyRoom: async () => false };
}

/** An IANA zone where it's 01:00–02:00 right now (inside the default 23:00–07:00 quiet hours). */
function quietZoneNow(): string {
  const utcHour = new Date().getUTCHours();
  const offset = ((1 - utcHour + 36) % 24) - 12; // −12..+11
  return offset === 0 ? "Etc/UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`; // Etc/GMT signs are inverted
}

describe("a party's share link (audit #4)", () => {
  it("is absolute, and its page carries the party's name for link previews, with no session needed", async () => {
    const host = await person();
    const p = await party(host);
    const detail = (await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(host) })).json();
    expect(detail.invite.web).toMatch(new RegExp(`^https://[^/]+/p/${p.id}$`));

    const page = await app.inject({ method: "GET", url: `/p/${p.id}` });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/^text\/html/);
    expect(page.body).toContain(`<meta property="og:title" content="${p.title}">`);
    expect(page.body).toContain(`<meta property="og:url" content="${detail.invite.web}">`);
    expect(page.body).toContain('<meta property="og:description" content="Play on Contestly">');

    const unknown = await app.inject({ method: "GET", url: "/p/not-a-party" });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.body).toContain('<meta property="og:title" content="Contestly">');
  });
});

describe("the didn't-start count and the party page count the same seats (audit, open question 5)", () => {
  const detailOf = async (u: User, id: string) => (await app.inject({ method: "GET", url: `/parties/${id}`, headers: as(u) })).json();

  it("a guest's seat counts on both, the host has none, and a player who left counts on neither", async () => {
    const { minPlayers } = await getPartyConfig();
    const [host, sammie, guest] = [await person(), await person(), await person({ isGuest: true, email: null, emailVerifiedAt: null })];
    const p = await party(host, { players: [sammie, guest], startsAt: inMinutes(10) });
    expect((await detailOf(host, p.id)).playerCount).toBe(2);

    // Sammie leaves before the lock; the page that loaded earlier said 2, the server now says 1 everywhere.
    expect((await app.inject({ method: "POST", url: `/parties/${p.id}/leave`, headers: as(sammie) })).statusCode).toBe(200);
    expect((await detailOf(host, p.id)).playerCount).toBe(1);

    await db.update(parties).set({ startsAt: new Date(Date.now() - 1000) }).where(eq(parties.id, p.id));
    expect(await startOrCancel(startDeps, p.id)).toBe("cancelled");
    const after = await detailOf(host, p.id);
    expect(after.cancellation).toMatchObject({ reason: "not_enough_players", joined: 1, needed: minPlayers });
    expect(after.playerCount).toBe(after.cancellation.joined);
  });
});
