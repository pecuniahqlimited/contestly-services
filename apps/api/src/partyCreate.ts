/**
 * Making a party: the one path for the builder (POST /parties) and a crew party. Stakes are checked
 * against the current limits and the host type's caps, a host's cash prize is held, the host's questions become the
 * party's set (ADR 0020: the host writes every one and never plays), the party's chat opens and invites go out. A
 * party made from a template keeps a copy of its name and occasion.
 */
import { and, eq, isNull, ne } from "drizzle-orm";
import { checkPartyLanes, cleanName,
  canOfferNonCashPrize, curateHostType, crewMembers, fundOfficialPrize, crews, db, getPartyConfig, joinPartyThread, ledger, parties, partyCardLine,
  partyPrizes, prospectiveHost, syncQuestionBank, systemLine, crewThreadId, cashAgeCheck, type Acting, type Party, type Tx, type User,
} from "@contestly/db";
import { notifyQueue, partyQueue } from "@contestly/queue";
import { BRAND_NOT_VERIFIED, BRAND_ROLE_FORBIDDEN, SPLITS, checkPrizeCaps, checkStakes, isFreeParty, isGoods, partyHasPrize, platformFeeKobo, postsToCorner, startsAtFor, type ChatMessage, type CreatePartyInput, type PartyTemplateCopy } from "@contestly/shared";
import { httpError } from "./httpError.js";
import { inviteToParty } from "./invites.js";
import { assertQuestionsClean, writePartyQuestions } from "./partyQuestions.js";
import { currentHostRules } from "./partyTemplates.js";

const notify = notifyQueue();
const partyJobs = partyQueue();

export interface CreateOptions {
  /** The party's copy of the template the body was prefilled from (withTemplate in partyTemplates.ts). */
  template?: PartyTemplateCopy | null;
  /** Created as this brand (ADR 0017): it publicly hosts the party and funds its prize; the creator isn't seated. */
  brand?: Acting | null;
}

export interface Created {
  party: Party;
  /** Lines written (a crew party's card): publish them after the reply. */
  lines: ChatMessage[];
}

/** A crew the user is in, for a crew party. */
async function crewForParty(tx: Tx, crewId: string, userId: string) {
  const [row] = await tx.select({ id: crews.id, name: crews.name }).from(crews)
    .innerJoin(crewMembers, and(eq(crewMembers.crewId, crews.id), eq(crewMembers.userId, userId)))
    .where(and(eq(crews.id, crewId), isNull(crews.archivedAt)));
  if (!row) throw httpError(403, "not_in_crew");
  return row;
}

export async function createParty(me: User, input: CreatePartyInput, opts: CreateOptions = {}): Promise<Created> {
  const [title, { lanes, laneOther }] = await Promise.all([cleanName("partyTitle", input.title), checkPartyLanes(input)]);
  const body = { ...input, title, lanes, laneOther };
  const startsAt = startsAtFor(body);
  assertQuestionsClean(body.questions);
  // The server decides: the current limits, and whether this host may offer goods (canOfferNonCashPrize, the one place that says).
  const brandId = opts.brand?.account.id ?? null;
  const [cfg, host, hostRules] = await Promise.all([getPartyConfig(), prospectiveHost(me.id, brandId), currentHostRules()]);
  const [refused] = checkStakes(body, cfg.limits, canOfferNonCashPrize(host));
  if (refused) throw httpError(422, refused);
  // An unverified brand hosts free parties only: approval unlocks entry fees, cash prizes and goods (ADR 0017 §7).
  if (host.isBrand && !host.isVerified && !isFreeParty(body)) throw httpError(422, BRAND_NOT_VERIFIED);
  if (brandId && body.crewId) throw httpError(422, "brand_crew_party");
  // A Host funds a cash prize from the brand's wallet only up to the brand's host spending limit; owners and admins
  // up to the caps above (ADR 0017 §3).
  const brand = opts.brand;
  if (brand?.role === "host" && body.funding === "host" && body.prizeKind === "cash" && body.hostPoolKobo > brand.brand.hostSpendLimitKobo) {
    throw httpError(403, BRAND_ROLE_FORBIDDEN, { capability: "parties.fund", role: "host", limitKobo: brand.brand.hostSpendLimitKobo });
  }
  /** Whose wallet the prize comes from: the party's public host. */
  const funder = brandId ?? me.id;
  /**
   * A cash prize from Contestly (the platform brand) is platform money (decided 19 Dec 2026): funded from
   * prize_funding within its own limits (official_prizes), with no fee, never from the brand's wallet.
   */
  const official = !!brand?.brand.isPlatform && body.funding === "host" && body.prizeKind === "cash";
  // The host has seen every answer (they wrote them), so every party with money stays inside its host type's caps
  // (Contestly's cash prizes inside official_prizes instead).
  const [overCap] = official ? [] : checkPrizeCaps(body, hostRules.capsByHost[curateHostType(host)]);
  if (overCap) throw httpError(422, overCap);
  const template = opts.template ?? null;
  // The platform fee on a host's cash prize, charged to the host on top of it and held with it (ADR 0020 §6).
  const feeKobo = official ? 0 : platformFeeKobo(body, cfg.limits);
  const lines: ChatMessage[] = [];
  const { party, invited } = await db.transaction(async (tx) => {
    // Hosting a prize party (a cash prize, or a brand's goods) is for 18+ (ADR 0018 §9): the person making it, also
    // when they make it as a brand.
    if (partyHasPrize(body)) await cashAgeCheck(tx, me);
    const crew = body.crewId ? await crewForParty(tx, body.crewId, me.id) : null;
    const [p] = await tx.insert(parties).values({ createdByUserId: me.id, brandId, title: body.title, lanes: body.lanes, laneOther: body.laneOther, entryKobo: body.entryKobo, maxPlayers: body.maxPlayers, questionCount: body.questions.length, questionSeconds: body.secondsPerQuestion, funding: body.funding, hostPoolKobo: body.hostPoolKobo, feeKobo, prizeKind: body.prizeKind, split: [...SPLITS[body.split].shares], limits: cfg.limits, visibility: body.visibility, coverColor: body.coverColor, coverEmoji: body.coverEmoji, startsAt, crewId: crew?.id, isSim: me.isSim, template, hostRules }).returning();
    // The host's cash prize and its fee are held now, so they can't be spent elsewhere: the prize paid out by place and
    // the fee taken at settlement, both released if cancelled. Goods move no money: one fulfilment record per winning place.
    if (official) await fundOfficialPrize(tx, p);
    else if (body.funding === "host" && body.prizeKind === "cash") await ledger.hold(tx, { userId: funder, amountKobo: body.hostPoolKobo + feeKobo, type: "party_fund", refType: "party", refId: p.id, idempotencyKey: `party_fund:${p.id}` });
    if (isGoods(body.prizeKind)) await tx.insert(partyPrizes).values(body.places.map((g, i) => ({ partyId: p.id, place: i + 1, text: g.text, valueKobo: g.valueKobo ?? null })));
    // The host wrote the set, so they host and never play (ADR 0020 §4): nobody is seated for hosting it.
    await writePartyQuestions(tx, p, body.questions, me.id);
    // Saved to the public host's question bank too (ADR 0021): a brand's for a brand party.
    await syncQuestionBank(tx, p);
    // The host's team is in the party's chat whether or not they play.
    await joinPartyThread(tx, p.id, me.id);
    await systemLine(tx, p.id, body.visibility === "public" ? "Party is open." : "Private party. Share the link to fill seats.");
    // A crew party asks the whole crew (crewmates count as connected) and lands in the crew's chat.
    const crewmates = crew ? (await tx.select({ id: crewMembers.userId }).from(crewMembers).where(and(eq(crewMembers.crewId, crew.id), ne(crewMembers.userId, me.id)))).map((m) => m.id) : [];
    if (crew) {
      lines.push(await partyCardLine(tx, await crewThreadId(tx, crew.id), p.id, me.id, `${me.displayName} started a crew party: ${p.title}`));
    }
    // Same guards as inviting later; a refused invite refuses the whole party, so nothing is half made.
    const invited = await inviteToParty(tx, p, me, [...body.inviteUserIds, ...crewmates]);
    return { party: p, invited };
  });
  // A public party goes up on the host's corner and pings its followers; a private one does neither (postsToCorner).
  if (postsToCorner(party.visibility)) await notify.add("party_created", { kind: "party_created", partyId: party.id, hostId: funder });
  if (invited.length) await notify.add("party_invite", { kind: "party_invite", partyId: party.id, fromUserId: me.id, toUserIds: invited });
  await partyJobs.add("start", { kind: "start", partyId: party.id }, { delay: Math.max(0, startsAt.getTime() - Date.now()), jobId: `start-${party.id}` });
  return { party, lines };
}
