/**
 * The host's team changes a published party's seats or start (PATCH /parties/:id) against the real database: the
 * rules (open, before the leave lock, never below the players in, inside the limits, a split's extra seat, the start
 * window), the start job moved with the start, the chat line, and the lobby room told; quick extend and its cap (ADR 0021).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, getPartyConfig, messagesPage, nudges, parties, partyThreadId, setPartyConfig, sql, takeSeat, type User } from "@contestly/db";
import { PARTY_EVENTS_CHANNEL, partyQueue } from "@contestly/queue";
import { PARTY_LEAVE_LOCK_SECONDS, partyEditedSchema } from "@contestly/shared";
import { valkey } from "../src/redis.js";
import { as, makeUser, testApp } from "./harness.js";

let app: Awaited<ReturnType<typeof testApp>>["app"];
let n = 0;
const person = () => makeUser(`pe${++n}`);
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000);
const edit = (u: User, partyId: string, payload: object) => app.inject({ method: "PATCH", url: `/parties/${partyId}`, headers: as(u), payload });

async function party(host: User, opts: { startsAt?: Date; split?: number[]; funding?: "pooled" | "host"; status?: "open" | "live"; players?: User[] } = {}) {
  const [p] = await db.insert(parties).values({
    createdByUserId: host.id, title: "Edit test", lanes: ["General knowledge"], entryKobo: 0, maxPlayers: 6,
    funding: opts.funding ?? "pooled", hostPoolKobo: opts.funding === "host" ? 1_000_000 : 0, split: opts.split ?? [100],
    status: opts.status ?? "open", startsAt: opts.startsAt ?? inMinutes(60),
  }).returning();
  for (const u of opts.players ?? []) await db.transaction((tx) => takeSeat(tx, p, u.id, 0));
  return p;
}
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

describe("the host edits a published party", () => {
  it("moves the start and changes the seats: the row, the start job, the chat line and the room", async () => {
    const host = await person();
    const p = await party(host, { players: [await person(), await person()] });
    const room = await listen();
    const startsAt = inMinutes(120).toISOString();
    const res = await edit(host, p.id, { maxPlayers: 10, startsAt });
    expect(res.statusCode, res.body).toBe(200);
    expect(partyEditedSchema.parse(res.json())).toMatchObject({ maxPlayers: 10, startsAt: new Date(startsAt).toISOString() });
    const [row] = await db.select().from(parties).where(eq(parties.id, p.id));
    expect(row.maxPlayers).toBe(10);
    expect(row.startsAt.toISOString()).toBe(new Date(startsAt).toISOString());
    const job = await partyQueue().getJob(`start-${p.id}`);
    expect(job?.data).toEqual({ kind: "start", partyId: p.id });
    expect(job!.timestamp + job!.opts.delay!).toBeGreaterThan(Date.now() + 119 * 60_000);
    const page = await messagesPage(await partyThreadId(db, p.id), { limit: 10 });
    expect(page.messages.map((m) => m.text)).toContain("The host changed the start time and the seats (now 10).");
    await expect.poll(() => room.heard.find((e) => e.partyId === p.id)).toEqual({ partyId: p.id, status: "edited", seats: { taken: 2, max: 10 } });
    await room.stop();
  });

  it("refuses seats below the players in, outside the limits, or short of a split's extra seat", async () => {
    const host = await person();
    const p = await party(host, { players: [await person(), await person(), await person()] });
    expect((await edit(host, p.id, { maxPlayers: 2 })).json()).toMatchObject({ error: "seats_below_players", details: { players: 3 } });
    expect((await edit(host, p.id, { maxPlayers: 100_000 })).json()).toMatchObject({ error: "seats_out_of_range" });
    const prize = await party(host, { funding: "host", split: [60, 30, 10] });
    expect((await edit(host, prize.id, { maxPlayers: 3 })).json()).toMatchObject({ error: "split_needs_seats", details: { seats: 4 } });
    expect((await edit(host, prize.id, { maxPlayers: 4 })).statusCode).toBe(200);
  });

  it("refuses a start outside the window, inside the leave lock, a party not open, and anyone not on the host's team", async () => {
    const host = await person();
    const p = await party(host);
    expect((await edit(host, p.id, { startsAt: inMinutes(0).toISOString() })).json()).toMatchObject({ error: "start_out_of_range" });
    expect((await edit(host, p.id, { startsAt: inMinutes(8 * 24 * 60).toISOString() })).json()).toMatchObject({ error: "start_out_of_range" });
    const soon = await party(host, { startsAt: new Date(Date.now() + (PARTY_LEAVE_LOCK_SECONDS - 10) * 1000) });
    expect((await edit(host, soon.id, { maxPlayers: 8 })).statusCode).toBe(409);
    const live = await party(host, { status: "live" });
    expect((await edit(host, live.id, { maxPlayers: 8 })).json()).toMatchObject({ error: "party_not_open" });
    expect((await edit(await person(), p.id, { maxPlayers: 8 })).statusCode).toBe(403);
    expect((await edit(host, p.id, {})).statusCode).toBe(400);
  });
});

describe("quick extend (ADR 0021)", () => {
  it("adds minutes to the start as it stands: the job moves, the chat says so, players hear it", async () => {
    const [host, ada] = [await person(), await person()];
    const p = await party(host, { players: [ada] });
    const res = await edit(host, p.id, { extendMinutes: 5 });
    expect(res.statusCode, res.body).toBe(200);
    const cfgCap = (await getPartyConfig()).extendCapMinutes;
    expect(partyEditedSchema.parse(res.json())).toEqual({ maxPlayers: 6, startsAt: new Date(p.startsAt.getTime() + 5 * 60_000).toISOString(), extendLeftMinutes: cfgCap - 5, lanes: p.lanes, visibility: p.visibility });
    const [row] = await db.select().from(parties).where(eq(parties.id, p.id));
    expect(row.extendedMinutes).toBe(5);
    const job = await partyQueue().getJob(`start-${p.id}`);
    expect(job!.timestamp + job!.opts.delay!).toBeGreaterThan(row.startsAt.getTime() - 5_000);
    const { messages } = await messagesPage(await partyThreadId(db, p.id), { limit: 5, viewerId: host.id });
    expect(messages.map((m) => m.text)).toContain("The host added 5 min.");
    expect(await db.select().from(nudges).where(and(eq(nudges.userId, ada.id), eq(nudges.kind, "party_rescheduled")))).toHaveLength(1);
    const detail = (await app.inject({ method: "GET", url: `/parties/${p.id}`, headers: as(host) })).json();
    expect(detail.hostLobby.extendLeftMinutes).toBe(cfgCap - 5);
  });

  it("stops at the party config's cap, whichever buttons add up to it, the fill card's Extend included", async () => {
    const host = await person();
    const p = await party(host);
    const was = await getPartyConfig();
    await setPartyConfig({ ...was, extendCapMinutes: 12 });
    try {
      expect((await edit(host, p.id, { extendMinutes: 10 })).statusCode).toBe(200);
      const over = await edit(host, p.id, { extendMinutes: 5 });
      expect(over.statusCode).toBe(409);
      expect(over.json()).toMatchObject({ error: "extend_cap_reached", details: { leftMinutes: 2 } });
      expect((await edit(host, p.id, { extendMinutes: 2 })).statusCode).toBe(200);
      expect((await edit(host, p.id, { extendMinutes: 2 })).json()).toMatchObject({ error: "extend_cap_reached", details: { leftMinutes: 0 } });
      // A reschedule to a chosen time isn't an extension.
      expect((await edit(host, p.id, { startsAt: inMinutes(180).toISOString() })).statusCode).toBe(200);
    } finally {
      await setPartyConfig(was);
    }
  });

  it("is refused inside the leave lock and once Start now ran; only steps of 2, 5 or 10, never with a chosen time", async () => {
    const host = await person();
    const soon = await party(host, { startsAt: new Date(Date.now() + (PARTY_LEAVE_LOCK_SECONDS - 30) * 1000) });
    expect((await edit(host, soon.id, { extendMinutes: 2 })).json().error).toBe("party_starting");
    const started = await party(host);
    await db.update(parties).set({ startNowAt: new Date(), startsAt: inMinutes(1) }).where(eq(parties.id, started.id));
    expect((await edit(host, started.id, { extendMinutes: 5 })).json().error).toBe("party_starting");
    const later = await party(host);
    expect((await edit(host, later.id, { extendMinutes: 3 })).statusCode).toBe(400);
    expect((await edit(host, later.id, { extendMinutes: 5, startsAt: inMinutes(90).toISOString() })).statusCode).toBe(400);
    expect((await edit(await person(), later.id, { extendMinutes: 5 })).json().error).toBe("host_team_only");
  });
});
