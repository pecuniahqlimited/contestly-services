/**
 * Colyseus game server. Rooms live in this process; Valkey (RedisPresence + RedisDriver) holds
 * presence, room discovery and pub/sub, so a second instance is config, not code. filterBy
 * partyId means joinOrCreate lands every player of a party in the same room.
 */
import { createServer } from "node:http";
// colyseus ships CJS with star re-exports Node's ESM lexer can't see; destructure the default.
import colyseus, { RedisPresence, RedisDriver } from "colyseus";
import { WebSocketTransport } from "@colyseus/ws-transport";
const { Server, matchMaker } = colyseus;
import { INBOX_ROOM, PARTY_ROOM } from "@contestly/shared";
import { assertAuthConfig } from "@contestly/auth";
import { PARTY_EVENTS_CHANNEL, QUEUE_PREFIX, makeRedis, startHeartbeat } from "@contestly/queue";
import { PartyRoom } from "./PartyRoom.js";
import { InboxRoom } from "./InboxRoom.js";
import { redisClaims, useRoomClaims } from "./roomClaims.js";
import { openRoomOnLive } from "./liveRooms.js";

// Refuses AUTH_MODE=dev in production.
assertAuthConfig();

const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

const http = createServer((_req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "realtime" }));
});

// Backstop: rooms guard their own work (SafeRoom), so this should never fire. If it does, log it loudly and
// keep serving every other room rather than dying on Node's default.
process.on("unhandledRejection", (err) => console.error("[realtime] unhandled rejection (a room let one escape SafeRoom):", err));

const presence = new RedisPresence(REDIS_URL);
const gameServer = new Server({
  // Cloudflare drops idle WebSockets at ~100s; Colyseus pings every few seconds by default, well under that.
  transport: new WebSocketTransport({ server: http }),
  presence,
  driver: new RedisDriver(REDIS_URL),
});

// One room per party across every realtime process: the claim lives in Valkey.
useRoomClaims(redisClaims(makeRedis()));
gameServer.define(PARTY_ROOM, PartyRoom).filterBy(["partyId"]);
// One per user: joinOrCreate with the user's own id; onAuth refuses anyone else.
gameServer.define(INBOX_ROOM, InboxRoom).filterBy(["userId"]);

// A party that goes live with nobody connected still gets its room, so its round runs (liveRooms.ts).
await presence.subscribe(PARTY_EVENTS_CHANNEL, (raw: unknown) => {
  openRoomOnLive({ createRoom: (partyId) => matchMaker.createRoom(PARTY_ROOM, { partyId }) }, raw)
    .catch((err) => console.error("[realtime] couldn't open the room for a live party (the watchdog's re-kick tries again):", err));
});

const port = Number(process.env.REALTIME_PORT ?? 4001);
await gameServer.listen(port);
console.log(`realtime (colyseus) listening on :${port}`);
// GET /health/deep reads it: this process is serving.
startHeartbeat(makeRedis(), QUEUE_PREFIX, "realtime");
