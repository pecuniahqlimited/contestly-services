/**
 * DEV ONLY: fill a party with bot players so one person can play a full round from their phone.
 *
 *   npm run dev:bots                       new free party (hosted by a bot, who writes its questions), 3 bots play, starts in 3 minutes
 *   npm run dev:bots -- <partyId>          3 bots join an existing open party
 *   npm run dev:bots -- --latest tunde     3 bots join tunde's newest open party
 *   npm run dev:bots -- --bots 5 --starts-in 2 --prize --questions 8
 *   npm run dev:bots -- --regulars --latest tunde   the same bots every run (@bot.chuks, @bot.funmi, …), to play again with
 *   npm run dev:bots -- --regulars --invite tunde   a new party hosted by @bot.bisi; a bot who's played with @tunde invites them
 *
 * Bots are real dev users, named "(bot)" with a 🤖, who join through the API, sit in the room and answer
 * with their own pace and accuracy. A new party's host is a bot of its own (a host never plays, ADR 0020) who writes
 * its questions (the sims' own; --prize puts up a ₦500 cash prize, else it's free). Like the sims, they read the right
 * answers from Postgres; nothing like this exists in the product. Press Enter while they wait to start the party now
 * instead of at its time.
 *
 * Refuses unless AUTH_MODE=dev.
 */
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { Client, type Room } from "colyseus.js";
import { and, desc, eq } from "drizzle-orm";
import { db, parties, partyQuestions, users } from "@contestly/db";
import { partyQueue } from "@contestly/queue";
import { MSG, PARTY_ROOM, kobo, type QuestionFormat } from "@contestly/shared";
import { RT, api, call, correctAnswer, hostCashPrize, inMinutes, leaveUnmarked, partyBody, simQuestions, sleep, wrongAnswer } from "./sim-lib.js";

if (process.env.AUTH_MODE !== "dev") {
  console.error("dev:bots only runs with AUTH_MODE=dev.");
  process.exit(1);
}
// Bots play with real dev accounts, so their parties show in the Parties tab like anyone's.
leaveUnmarked();

/** The first hosts a new party (and never plays it); the rest play. */
const BOT_NAMES = ["Bisi", "Chuks", "Funmi", "Musa", "Ngozi", "Tobi", "Uche"];
/**
 * Fresh bots every run unless --regulars. Regulars are people you've played with: your people, to invite and play again.
 */
const regulars = process.argv.includes("--regulars");
const RUN = Date.now().toString(36).slice(-4);
const BOTS = BOT_NAMES.map((name) => ({ handle: regulars ? `bot.${name.toLowerCase()}` : `bot.${name.toLowerCase()}.${RUN}`, displayName: `${name} (bot)` }));
const BOT_EMOJI = "🤖";
const DEFAULT_BOTS = 3;
const DEFAULT_QUESTIONS = 5;
const DEFAULT_STARTS_IN_MINUTES = 3;
/** --prize: the host bot puts up the smallest cash prize the default limits allow; only verified brands offer goods. */
const PRIZE_KOBO = kobo(500);
/** Each bot gets its own accuracy and pace, so the standings move. */
const ACCURACY = { min: 0.35, max: 0.85 };
/** Bots answer between these shares of the question's time. */
const PACE = { min: 0.2, max: 0.85 };
/** Chance a bot drops a sticker on a standings screen. */
const STICKER_CHANCE = 0.3;
const STICKERS = ["🔥", "😤", "😂", "🙌🏾", "👀"];

/** Flags that take a value; anything else not starting with -- is the party id. */
const VALUE_FLAGS = new Set(["--bots", "--starts-in", "--questions", "--latest", "--invite"]);
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const count = Math.min(BOTS.length - 1, Math.max(1, Number(flag("--bots") ?? DEFAULT_BOTS)));
const startsInMinutes = Math.max(1, Number(flag("--starts-in") ?? DEFAULT_STARTS_IN_MINUTES));
const questionCount = Math.min(30, Math.max(3, Number(flag("--questions") ?? DEFAULT_QUESTIONS)));
const prize = args.includes("--prize");
const partyArg = args.find((a, i) => !a.startsWith("--") && !VALUE_FLAGS.has(args[i - 1]));
const latestOf = flag("--latest")?.trim().toLowerCase();
const inviteHandle = flag("--invite")?.trim().toLowerCase();
if (inviteHandle && (partyArg || latestOf)) {
  console.error("--invite makes a new party; leave out the party id and --latest.");
  process.exit(1);
}

/** The newest open party this handle created, so you needn't copy its id off the phone. */
async function latestOpenParty(handle: string): Promise<string> {
  const [host] = await db.select({ id: users.id }).from(users).where(eq(users.handle, handle));
  if (!host) throw new Error(`No user @${handle}.`);
  const [p] = await db.select({ id: parties.id, title: parties.title }).from(parties)
    .where(and(eq(parties.createdByUserId, host.id), eq(parties.status, "open")))
    .orderBy(desc(parties.createdAt)).limit(1);
  if (!p) throw new Error(`@${handle} has no open party.`);
  console.log(`@${handle}'s newest open party: "${p.title}" (${p.id}).`);
  return p.id;
}

/**
 * A bot invites someone through the API, so the same guards apply: they must be its contact, share a crew, or have
 * played with it. The host bot never plays, so the first seated bot who has played with them sends it.
 */
async function inviteFrom(handles: string[], partyId: string, handle: string) {
  const [u] = await db.select({ id: users.id }).from(users).where(eq(users.handle, handle));
  if (!u) throw new Error(`No user @${handle}.`);
  for (const from of handles) {
    const { status } = await call<{ error?: string }>(from, "POST", `/parties/${partyId}/invites`, { userIds: [u.id] });
    if (status === 201) return console.log(`@${from} invited @${handle}; it's in their Chats › Parties.`);
  }
  console.error(`No bot could invite @${handle}: none of them has played with them. Play a round with --regulars first.`);
  process.exit(1);
}

const between = ({ min, max }: { min: number; max: number }) => min + Math.random() * (max - min);
const [hostBot, ...playerBots] = BOTS;
const bots = playerBots.slice(0, count).map((b) => ({ ...b, accuracy: between(ACCURACY), id: "" }));

for (const b of [hostBot, ...bots]) {
  await api(b.handle, "POST", "/me", { handle: b.handle, displayName: b.displayName, avatarEmoji: BOT_EMOJI });
  if ("id" in b) b.id = (await api(b.handle, "GET", "/me")).id;
  await api(b.handle, "POST", "/wallet/dev-topup", { nairaAmount: 1000 });
}

let partyId = partyArg ?? (latestOf ? await latestOpenParty(latestOf) : undefined);
const creating = !partyId;
if (!partyId) {
  const party = await api(hostBot.handle, "POST", "/parties", partyBody("Quiz night with the bots", {
    questions: simQuestions(questionCount), secondsPerQuestion: 10, startsAt: inMinutes(startsInMinutes), maxPlayers: 10, visibility: "public",
    ...(prize ? hostCashPrize(PRIZE_KOBO) : {}),
  }));
  partyId = party.id as string;
  console.log(`Created "${party.title}" (${partyId}), ${questionCount} questions, ${prize ? "a ₦500 prize" : "free"}, hosted by ${hostBot.displayName}, starting in ${startsInMinutes} min.`);
}

const detail = await api(bots[0].handle, "GET", `/parties/${partyId}`);
if (detail.status !== "open") {
  console.error(`That party is ${detail.status}; bots can only join an open party.`);
  process.exit(1);
}
for (const b of bots) {
  const res = await call(b.handle, "POST", `/parties/${partyId}/join`);
  if (!res.body.joined) throw new Error(`${b.handle} couldn't join: ${res.status} ${JSON.stringify(res.body)}`);
}
console.log(`${bots.map((b) => b.displayName).join(", ")} joined "${detail.title}".`);
if (creating && inviteHandle) await inviteFrom(bots.map((b) => b.handle), partyId, inviteHandle);

const answerKey = async (questionId: string) => (await db.select().from(partyQuestions).where(eq(partyQuestions.id, questionId)))[0];

let resolveDone!: () => void;
const done = new Promise<void>((r) => (resolveDone = r));
const rooms: Room[] = [];
for (const b of bots) {
  const room = await new Client(RT).joinOrCreate(PARTY_ROOM, { partyId, devUser: b.handle });
  rooms.push(room);
  room.onMessage(MSG.question, async (q: { questionId: string; seconds: number }) => {
    const row = await answerKey(q.questionId);
    if (!row) return;
    const right = Math.random() < b.accuracy;
    const answer = (right ? correctAnswer : wrongAnswer)(row.format as QuestionFormat, row.payload);
    await sleep(q.seconds * 1000 * between(PACE));
    room.send(MSG.answer, answer);
  });
  room.onMessage(MSG.standings, async () => {
    if (Math.random() >= STICKER_CHANCE) return;
    await sleep(between({ min: 500, max: 2500 }));
    room.send(MSG.chat, { clientMsgId: randomUUID(), sticker: STICKERS[Math.floor(Math.random() * STICKERS.length)] });
  });
  room.onMessage(MSG.finalStandings, (f: { rows: { userId: string; rank: number; score: number }[] }) => {
    if (b !== bots[0]) return;
    console.log("\nFinal standings:");
    for (const r of f.rows) console.log(`  ${r.rank}. ${bots.find((x) => x.id === r.userId)?.displayName ?? r.userId}  ${r.score}`);
    resolveDone();
  });
  room.onMessage(MSG.phase, (p: { phase: string }) => {
    if (b !== bots[0]) return;
    if (p.phase === "cancelled") {
      console.log("The party was cancelled (not enough players). Anything held for it is released.");
      resolveDone();
    }
  });
  for (const t of [MSG.reveal, MSG.chatMessage, MSG.chatAck, MSG.presence, MSG.questionVoided, MSG.error]) room.onMessage(t, () => {});
}

const startsAt = new Date(detail.startsAt);
console.log(`Bots are in the room. The party starts at ${startsAt.toLocaleTimeString()}.`);
if (process.stdin.isTTY) {
  console.log("Press Enter to start it now.");
  const rl = createInterface({ input: process.stdin });
  rl.once("line", async () => {
    rl.close();
    const job = await partyQueue().getJob(`start-${partyId}`);
    if (job && (await job.isDelayed())) {
      await job.promote();
      console.log("Starting now.");
    } else console.log("It's already starting.");
  });
}

await done;
await Promise.all(rooms.map((room) => room.leave().catch(() => undefined)));
console.log("Bots left the room.");
process.exit(0);
