import type { FastifyInstance } from "fastify";
import { and, eq, inArray, asc, count } from "drizzle-orm";
import { db, users, parties, partyPlayers, publicHostId, getPartyConfig, hostCancelParty, leaveSeat, takeSeat, joinPartyThread, messagesPage, partyThreadId, prospectiveHost, canOfferNonCashPrize, curateHostType, systemLine, simVisibleTo, cornerReach, cashAgeCheck, platformBrandId, officialAllowance } from "@contestly/db";
import { type ChatMessage, type LeavePartyResponse, type PartyCancelledEvent, type SeatsChangedEvent, type PartyEditedEvent, editPartySchema, hostCancelMessage, hostCancelSchema, partiesTabOrder, SIGN_UP_REQUIRED, partyHasPrize, createPartySchema, partyLimitsResponseSchema, inviteToPartySchema, questionDisclosure, visibleLimits, postsToCorner } from "@contestly/shared";
import { notifyQueue, partyQueue, PARTY_EVENTS_CHANNEL } from "@contestly/queue";
import { requireSession, requireUser, uuidParam } from "../auth.js";
import { actor } from "../acting.js";
import { barredFromPlaying } from "../partyQuestions.js";
import { partySummaries } from "../partySummaries.js";
import { potKobo } from "../places.js";
import { publishLine } from "../chats.js";
import { valkey } from "../redis.js";
import { createParty } from "../partyCreate.js";
import { editParty } from "../partyEdit.js";
import { hostLobbyFor, startPartyNow } from "../partyStartNow.js";
import { currentHostRules, withTemplate } from "../partyTemplates.js";
import { acceptInvite, dismissInvite, inviteToParty, partyLinks, pendingInviter } from "../invites.js";
import { followedCornerIds, hostCornerOf } from "../corners.js";

const notify = notifyQueue();
/** Party detail carries the latest lines; older ones page in from GET /chats/:threadId/messages. */
const PARTY_DETAIL_CHAT_LINES = 50;

export async function partiesRoutes(app: FastifyInstance) {
  /**
   * The Parties tab: public parties (from any host, corner or not), filling-up ones pinned on top, then starting
   * soonest (partiesTabOrder; row 7's recommendations replace it). ?filter=following (corners you follow) | brands.
   */
  app.get("/parties", async (req) => {
    const me = req.auth?.user;
    const { filter } = (req.query ?? {}) as { filter?: string };
    const rows = await db.select().from(parties)
      .where(and(inArray(parties.status, ["open", "live"]), eq(parties.visibility, "public"), simVisibleTo(me, parties.isSim)))
      .orderBy(asc(parties.startsAt)).limit(50);
    let cards = await partySummaries(rows, me?.id);
    if (filter === "brands") cards = cards.filter((c) => c.host.isBrand);
    if (filter === "following" && me) {
      const hosts = new Set((await followedCornerIds(me.id)).map((c) => c.ownerId));
      cards = cards.filter((c) => hosts.has(c.host.id));
    }
    return partiesTabOrder(cards, new Date());
  });

  /** What the signed-in host may choose in the Stakes scene now (the fee included), their prize cap, and whether they may offer goods. */
  app.get("/parties/limits", { config: { actAs: "parties.host" } }, async (req) => {
    const { person, as } = await actor(req);
    // As a brand (ADR 0017): its goods, its corner's reach, and whether it's verified (an unverified brand hosts free parties only).
    const [cfg, host, corner, rules] = await Promise.all([getPartyConfig(), prospectiveHost(person.id, as.isBrand ? as.id : null), cornerReach(as.id), currentHostRules()]);
    // Contestly (the platform brand): its cash prizes are platform money, inside its own limits and with no fee.
    const official = as.isBrand && as.id === (await platformBrandId(db)) ? await officialAllowance(as.id) : null;
    const hostPrizeCapKobo = official
      ? Math.min(cfg.limits.hostPrizeMaxKobo, official.maxPrizePerPartyKobo, official.leftKobo)
      : Math.min(cfg.limits.hostPrizeMaxKobo, rules.capsByHost[curateHostType(host)].maxHostPrizeKobo);
    return partyLimitsResponseSchema.parse({ limits: visibleLimits(cfg.limits), hostPrizeCapKobo, rakeBps: cfg.rakeBps, hostCutBps: cfg.hostCutBps, canOfferGoods: canOfferNonCashPrize(host), freeOnly: host.isBrand && !host.isVerified, corner, official });
  });

  /** The builder's publish: the host's own questions (ADR 0020). With `template`, a pace or cover left out is the template's. */
  app.post("/parties", { config: { actAs: "parties.host" } }, async (req, reply) => {
    const { person: me, brand } = await actor(req);
    const { body, copy } = await withTemplate(req.body);
    const { party, lines } = await createParty(me, createPartySchema.parse(body), { template: copy, brand });
    for (const line of lines) await publishLine(line);
    const [[summary], corner] = await Promise.all([partySummaries([party], me.id), cornerReach(publicHostId(party))]);
    return reply.code(201).send({ ...summary, questions: questionDisclosure(party), postsToCorner: !!corner && postsToCorner(party.visibility), corner });
  });

  app.get("/parties/:id", async (req, reply) => {
    const id = uuidParam(req);
    const [p] = await db.select().from(parties).where(eq(parties.id, id));
    if (!p) return reply.code(404).send({ error: "not_found" });
    const me = req.auth?.user;
    const [[summary], invitedBy, hostCorner] = await Promise.all([partySummaries([p], me?.id), pendingInviter(p.id, me?.id), hostCornerOf(publicHostId(p), me?.id)]);
    const players = await db.select({ id: users.id, handle: users.handle, displayName: users.displayName, avatarEmoji: users.avatarEmoji, score: partyPlayers.score, rank: partyPlayers.rank, prizeKobo: partyPlayers.prizeKobo }).from(partyPlayers).innerJoin(users, eq(users.id, partyPlayers.userId)).where(eq(partyPlayers.partyId, id));
    const threadId = await partyThreadId(db, p.id);
    const { messages } = await messagesPage(threadId, { limit: PARTY_DETAIL_CHAT_LINES, viewerId: me?.id });
    const hostLobby = await hostLobbyFor(p, me?.id, players.length);
    return { ...summary, questions: questionDisclosure(p), invite: partyLinks(p.id), invitedBy, hostCorner, players, joined: !!me && players.some((x) => x.id === me.id), threadId, chat: messages, hostLobby, serverNow: new Date().toISOString() };
  });

  /** Invite people I'm connected to. Players and the host's team, while the party is open (invites.ts has the guards). */
  app.post("/parties/:id/invites", async (req, reply) => {
    const me = requireUser(req);
    const id = uuidParam(req);
    const { userIds } = inviteToPartySchema.parse(req.body);
    const invited = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(parties).where(eq(parties.id, id)).for("update");
      if (!p) throw Object.assign(new Error("not_found"), { statusCode: 404 });
      return inviteToParty(tx, p, me, userIds);
    });
    if (invited.length) await notify.add("party_invite", { kind: "party_invite", partyId: id, fromUserId: me.id, toUserIds: invited });
    return reply.code(201).send({ invited: invited.length });
  });

  /** The viewer turns down their invite to this party. Joining accepts it instead. */
  app.post("/parties/:id/invite/dismiss", async (req) => {
    const me = requireUser(req);
    await dismissInvite(uuidParam(req), me.id);
    return { status: "dismissed" as const };
  });

  /** Join: charges bonus coins first, then cash, inside one transaction with a row lock on the party. */
  app.post("/parties/:id/join", async (req, reply) => {
    const me = requireSession(req);
    const id = uuidParam(req);
    let line: ChatMessage | undefined;
    let seats: SeatsChangedEvent["seats"] | undefined;
    const result = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(parties).where(eq(parties.id, id)).for("update");
      if (!p) return { status: 404, body: { error: "not_found" } };
      if (p.status !== "open") return { status: 409, body: { error: "party_not_open" } };
      // Guests play free parties only: nothing to win, cash or goods (CLAUDE.md, Onboarding: a prize party needs sign-up).
      if (me.isGuest && partyHasPrize(p)) return { status: 403, body: { error: SIGN_UP_REQUIRED } };
      if (await barredFromPlaying(p, me.id)) return { status: 403, body: { error: "seen_the_questions_cannot_play" } };
      const [{ n }] = await tx.select({ n: count() }).from(partyPlayers).where(eq(partyPlayers.partyId, id));
      if (Number(n) >= p.maxPlayers) return { status: 409, body: { error: "party_full" } };
      const already = await tx.select().from(partyPlayers).where(and(eq(partyPlayers.partyId, id), eq(partyPlayers.userId, me.id)));
      if (already.length) return { status: 200, body: { joined: true, replayed: true } };
      // A prize party is for 18+ (ADR 0018 §9): 403 age_confirmation_required or age_restricted. Asked only when a
      // seat is really about to be taken, so a full party or a replayed join never asks.
      if (partyHasPrize(p)) await cashAgeCheck(tx, me);
      const paid = await takeSeat(tx, p, me.id, p.entryKobo);
      await acceptInvite(tx, id, me.id);
      await joinPartyThread(tx, id, me.id);
      line = await systemLine(tx, id, `${me.displayName} joined`);
      seats = { taken: Number(n) + 1, max: p.maxPlayers };
      return { status: 201, body: { joined: true, paid, potKobo: potKobo(p, Number(n) + 1) } };
    });
    if (line) await publishLine(line);
    if (seats) await publishPartyEvent({ partyId: id, status: "player_joined", userId: me.id, seats } satisfies SeatsChangedEvent);
    // "One of your people joined your party" (row 9); guests aren't anyone's people.
    if (seats && !me.isGuest) await notify.add("party_joined", { kind: "party_joined", partyId: id, userId: me.id });
    req.log.info({ partyId: id, userId: me.id, status: result.status }, "party join");
    return reply.code(result.status).send(result.body);
  });

  /**
   * Leave: a seated player who isn't the host, while the party is open and outside the leave lock
   * (CLAUDE.md, Parties). The whole entry comes back as it was paid, in one transaction with the row
   * lock; a retry or a double tap gets the same result. The lobby room hears it over party:events.
   */
  app.post("/parties/:id/leave", async (req, reply) => {
    const me = requireSession(req);
    const id = uuidParam(req);
    const result = await db.transaction(async (tx) => {
      const [p] = await tx.select().from(parties).where(eq(parties.id, id)).for("update");
      if (!p) return null;
      return { p, out: await leaveSeat(tx, p, me) };
    });
    if (!result) return reply.code(404).send({ error: "not_found" });
    const { p, out } = result;
    req.log.info({ partyId: id, userId: me.id, outcome: out.ok ? (out.replayed ? "replayed" : "left") : out.error }, "party leave");
    if (!out.ok) return reply.code(out.status).send({ error: out.error });
    const seats = { taken: out.taken, max: p.maxPlayers };
    if (!out.replayed) {
      if (out.line) await publishLine(out.line);
      await publishPartyEvent({ partyId: id, status: "player_left", userId: me.id, seats } satisfies SeatsChangedEvent);
    }
    const body: LeavePartyResponse = { left: true, replayed: out.replayed, refund: out.refund, potKobo: potKobo(p, out.taken), seats };
    return body;
  });

  /**
   * The host's team changes the seats or the start of a party that's open, before the leave lock (shared's
   * partyEdit.ts). A moved start moves the start job; the chat and the lobby room hear it.
   */
  app.patch("/parties/:id", async (req) => {
    const me = requireUser(req);
    const id = uuidParam(req);
    const out = await editParty(me.id, id, editPartySchema.parse(req.body ?? {}));
    if (out.startsAt) await rescheduleStart(id, out.startsAt);
    if (out.line) await publishLine(out.line);
    await publishPartyEvent({ partyId: id, status: "edited", seats: out.seats } satisfies PartyEditedEvent);
    req.log.info({ partyId: id, userId: me.id, ...out.result }, "party edited by host");
    return out.result;
  });

  /**
   * Start now (shared's partyEdit.ts): the host's team, while it's open, with minPlayers seated and a playable set. The
   * start moves to the countdown's end and the start job with it; the lobby hears the new start, the chat says so, and
   * seated players get party_rescheduled ("starting in 1 min") from the same transaction.
   */
  app.post("/parties/:id/start-now", async (req) => {
    const me = requireUser(req);
    const id = uuidParam(req);
    const out = await startPartyNow(me.id, id);
    if (!out.result.replayed) {
      await rescheduleStart(id, out.startsAt);
      if (out.line) await publishLine(out.line);
      await publishPartyEvent({ partyId: id, status: "edited", seats: out.seats } satisfies PartyEditedEvent);
    }
    req.log.info({ partyId: id, userId: me.id, ...out.result }, "party start now");
    return out.result;
  });

  /**
   * The host cancels their own party (CLAUDE.md, Parties): while it's open, inside the leave lock too, until
   * it goes live. Every seat refunded the way it was paid through the one cancel path, with the row locked;
   * a retry answers the same. The room is told over party:events; the party_cancelled nudge commits with the cancel.
   */
  app.post("/parties/:id/cancel", async (req, reply) => {
    const me = requireUser(req);
    const id = uuidParam(req);
    const { reason } = hostCancelSchema.parse(req.body ?? {});
    const out = await db.transaction((tx) => hostCancelParty(tx, id, me.id, reason));
    if (!out) return reply.code(404).send({ error: "not_found" });
    req.log.info({ partyId: id, userId: me.id, outcome: out.ok ? (out.result.replayed ? "replayed" : "cancelled") : out.error }, "party cancel by host");
    if (!out.ok) return reply.code(out.status).send({ error: out.error });
    if (!out.result.replayed) {
      if (out.line) await publishLine(out.line);
      await publishPartyEvent({ partyId: id, status: "cancelled", by: "host", message: hostCancelMessage(out.party) } satisfies PartyCancelledEvent);
    }
    return out.result;
  });
}

/** API → realtime, over Valkey (never a direct call). */
const publishPartyEvent = (ev: SeatsChangedEvent | PartyCancelledEvent | PartyEditedEvent) => valkey().publish(PARTY_EVENTS_CHANNEL, JSON.stringify(ev));

const startJobs = partyQueue();
/** The start job (jobId start-<party>, made at creation) moves to the new start: the delayed one goes, a new one is queued. */
async function rescheduleStart(partyId: string, startsAt: Date) {
  const jobId = `start-${partyId}`;
  const job = await startJobs.getJob(jobId);
  if (job) await job.remove();
  await startJobs.add("start", { kind: "start", partyId }, { delay: Math.max(0, startsAt.getTime() - Date.now()), jobId });
}
