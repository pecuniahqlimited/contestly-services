/**
 * My templates (ADR 0021): a host's own saved sets, with their answers, private to the owner (a person, or a brand's
 * account, which its team uses with `parties.host`). Saved from the builder or from a party the owner hosted; at most
 * the party config's hostTemplatesMax each. The occasion is one of Contestly's current templates' occasions. Text goes
 * through the word list (placeholders are allowed here: publishing checks them).
 */
import { and, count, desc, eq, sql } from "drizzle-orm";
import { cleanName, currentPartyTemplates, db, getPartyConfig, hostTemplates, isHostTeam, markSetSeen, parties, partyQuestionRows, publicHostId, type Tx, type User } from "@contestly/db";
import { QUESTION_TEXT_UNSAFE, firstUnsafeQuestion, partyQuestionFromPayload, type PartyQuestion } from "@contestly/shared";
import {
  OCCASION_UNKNOWN, TEMPLATE_CAP_REACHED, occasionLabel, type HostTemplate, type HostTemplateBody, type HostTemplatesResponse, type Occasion,
} from "@contestly/shared/hostBank";
import { httpError } from "./httpError.js";

type Row = typeof hostTemplates.$inferSelect;

const view = (r: Row): HostTemplate => ({
  id: r.id, name: r.name, occasion: r.occasion, cover: { color: r.coverColor, emoji: r.coverEmoji }, secondsPerQuestion: r.secondsPerQuestion,
  questions: r.questions as HostTemplate["questions"], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

/** Contestly's templates' occasions, in the picker's order, each once. */
export async function occasions(): Promise<Occasion[]> {
  const { config } = await currentPartyTemplates();
  const ids = [...new Set(config.templates.map((t) => t.occasion))];
  return ids.map((id) => ({ id, label: occasionLabel(id) }));
}

async function assertOccasion(occasion: string) {
  if (!(await occasions()).some((o) => o.id === occasion)) throw httpError(422, OCCASION_UNKNOWN);
}

function assertClean(qs: PartyQuestion[]) {
  const at = firstUnsafeQuestion(qs);
  if (at >= 0) throw httpError(422, QUESTION_TEXT_UNSAFE, { index: at });
}

export async function listHostTemplates(ownerId: string): Promise<HostTemplatesResponse> {
  const [rows, cfg, occ] = await Promise.all([
    db.select().from(hostTemplates).where(eq(hostTemplates.ownerId, ownerId)).orderBy(desc(hostTemplates.updatedAt)),
    getPartyConfig(), occasions(),
  ]);
  return { templates: rows.map(view), max: cfg.hostTemplatesMax, occasions: occ };
}

/** The owner's row, as every write that counts against a per-account cap locks it first. */
const sqlLockUser = (id: string) => sql`select 1 from users where id = ${id} for no key update`;

/** Under the cap, counted with the owner's row locked so two saves at once can't both slip in. */
async function insertTemplate(owner: User, createdBy: User, body: HostTemplateBody): Promise<HostTemplate> {
  await assertOccasion(body.occasion);
  assertClean(body.questions);
  const name = await cleanName("partyTitle", body.name);
  const { hostTemplatesMax } = await getPartyConfig();
  return db.transaction(async (tx: Tx) => {
    await tx.execute(sqlLockUser(owner.id));
    const [{ n }] = await tx.select({ n: count() }).from(hostTemplates).where(eq(hostTemplates.ownerId, owner.id));
    if (Number(n) >= hostTemplatesMax) throw httpError(409, TEMPLATE_CAP_REACHED, { max: hostTemplatesMax });
    const [row] = await tx.insert(hostTemplates).values({
      ownerId: owner.id, createdByUserId: createdBy.id, name, occasion: body.occasion, coverColor: body.cover.color, coverEmoji: body.cover.emoji,
      secondsPerQuestion: body.secondsPerQuestion, questions: body.questions,
    }).returning();
    return view(row);
  });
}

/** From the builder: what's in it now. */
export const saveHostTemplate = (owner: User, createdBy: User, body: HostTemplateBody) => insertTemplate(owner, createdBy, body);

/**
 * From a party the owner publicly hosts, at any status: its set, cover and pace. Reading the set marks the reader as
 * having seen it, as any read of a set does (they're on the host's team, so they can't play it anyway).
 */
export async function saveTemplateFromParty(owner: User, person: User, partyId: string, named: { name: string; occasion: string }): Promise<HostTemplate> {
  const [p] = await db.select().from(parties).where(eq(parties.id, partyId));
  if (!p || publicHostId(p) !== owner.id || !(await isHostTeam(p, person.id))) throw httpError(404, "not_found");
  const questions = (await partyQuestionRows(db, partyId)).map((r) => partyQuestionFromPayload(r.format, r.payload, r.explanation)).filter((q): q is PartyQuestion => !!q);
  if (!questions.length) throw httpError(409, "no_questions");
  if (p.status === "open") await markSetSeen(db, partyId, person.id);
  return insertTemplate(owner, person, { ...named, cover: { color: p.coverColor, emoji: p.coverEmoji }, secondsPerQuestion: p.questionSeconds, questions });
}

async function ownTemplate(ownerId: string, id: string): Promise<Row> {
  const [row] = await db.select().from(hostTemplates).where(and(eq(hostTemplates.id, id), eq(hostTemplates.ownerId, ownerId)));
  if (!row) throw httpError(404, "not_found");
  return row;
}

export async function editHostTemplate(ownerId: string, id: string, patch: Partial<HostTemplateBody>): Promise<HostTemplate> {
  await ownTemplate(ownerId, id);
  if (patch.occasion) await assertOccasion(patch.occasion);
  if (patch.questions) assertClean(patch.questions);
  const name = patch.name !== undefined ? await cleanName("partyTitle", patch.name) : undefined;
  const [row] = await db.update(hostTemplates).set({
    ...(name !== undefined ? { name } : {}),
    ...(patch.occasion ? { occasion: patch.occasion } : {}),
    ...(patch.cover ? { coverColor: patch.cover.color, coverEmoji: patch.cover.emoji } : {}),
    ...(patch.secondsPerQuestion ? { secondsPerQuestion: patch.secondsPerQuestion } : {}),
    ...(patch.questions ? { questions: patch.questions } : {}),
    updatedAt: new Date(),
  }).where(and(eq(hostTemplates.id, id), eq(hostTemplates.ownerId, ownerId))).returning();
  return view(row);
}

export async function deleteHostTemplate(ownerId: string, id: string): Promise<void> {
  await ownTemplate(ownerId, id);
  await db.delete(hostTemplates).where(and(eq(hostTemplates.id, id), eq(hostTemplates.ownerId, ownerId)));
}
