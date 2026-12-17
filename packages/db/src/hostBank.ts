/**
 * A host's question bank (ADR 0021): every distinct question in the sets of the parties its owner publicly hosts
 * (publicHostId), as written, private to the owner. The bank follows each open party's set: syncQuestionBank() runs in
 * the transaction of every change to it, so an entry is exactly "a question some party of mine holds". Removed by the
 * moderation queue with its party question, and with the account.
 */
import { createHash } from "node:crypto";
import { and, desc, eq, ilike, inArray, isNotNull, sql } from "drizzle-orm";
import { partyQuestionFromPayload, type PartyQuestion } from "@contestly/shared";
import { BANK_ENTRY_PARTIES, questionKeyText, questionSearchText, type BankEntry, type BankParty, type QuestionBankQuery, type QuestionBankResponse } from "@contestly/shared/hostBank";
import { db, type Tx } from "./client.js";
import { publicHostId } from "./host.js";
import { hostTemplates, parties, partyQuestions, questionBank, questionBankUses } from "./schema.js";

type Conn = Tx | typeof db;

const contentKey = (q: PartyQuestion) => createHash("sha256").update(questionKeyText(q)).digest("hex");

/** A party question row as the host wrote it, or null for a format hosts don't write. */
const written = (r: typeof partyQuestions.$inferSelect) => partyQuestionFromPayload(r.format, r.payload, r.explanation);

/**
 * Make the owner's bank match this party's set: an entry for each distinct question in it, a use row pointing at the
 * party's question, and entries no party holds any more removed. Idempotent; call it after any write to the set.
 */
export async function syncQuestionBank(tx: Tx, party: { id: string; createdByUserId: string; brandId: string | null }): Promise<void> {
  const ownerId = publicHostId(party);
  const rows = await tx.select().from(partyQuestions).where(eq(partyQuestions.partyId, party.id));
  const byKey = new Map<string, { q: PartyQuestion; questionId: string }>();
  for (const r of rows) {
    const q = written(r);
    if (!q) continue;
    const key = contentKey(q);
    if (!byKey.has(key)) byKey.set(key, { q, questionId: r.id });
  }
  await tx.delete(questionBankUses).where(eq(questionBankUses.partyId, party.id));
  if (byKey.size) {
    const keyed = [...byKey.entries()];
    await tx.insert(questionBank).values(keyed.map(([key, { q }]) => ({ ownerId, contentKey: key, format: q.format, question: q, searchText: questionSearchText(q) })))
      .onConflictDoNothing({ target: [questionBank.ownerId, questionBank.contentKey] });
    const entries = await tx.select({ id: questionBank.id, key: questionBank.contentKey }).from(questionBank)
      .where(and(eq(questionBank.ownerId, ownerId), inArray(questionBank.contentKey, keyed.map(([k]) => k))));
    await tx.insert(questionBankUses).values(entries.map((e) => ({ entryId: e.id, partyId: party.id, partyQuestionId: byKey.get(e.key)!.questionId })));
  }
  await removeOrphans(tx, ownerId);
}

/**
 * The owner's entries no party holds any more. All of the owner's, not just this party's: a deleted party question
 * takes its use row with it (the foreign key cascades) before the sync runs.
 */
async function removeOrphans(tx: Tx, ownerId: string) {
  await tx.delete(questionBank).where(and(eq(questionBank.ownerId, ownerId),
    sql`not exists (select 1 from ${questionBankUses} u where u.entry_id = "question_bank"."id")`));
}

/** The moderation queue removed this party question: its bank entry goes too (ADR 0021 §5). */
export async function removeFromBankByPartyQuestion(tx: Tx, partyQuestionId: string): Promise<void> {
  const uses = await tx.select({ entryId: questionBankUses.entryId }).from(questionBankUses).where(eq(questionBankUses.partyQuestionId, partyQuestionId));
  if (uses.length) await tx.delete(questionBank).where(inArray(questionBank.id, uses.map((u) => u.entryId)));
}

/** An account's bank and templates, with the account (archiveAccount). */
export async function deleteHostContent(tx: Tx, ownerId: string): Promise<void> {
  await tx.delete(questionBank).where(eq(questionBank.ownerId, ownerId));
  await tx.delete(hostTemplates).where(eq(hostTemplates.ownerId, ownerId));
}

/** One of the owner's entries, or null (another host's is "not found" too). */
export async function deleteBankEntry(ownerId: string, entryId: string): Promise<boolean> {
  const gone = await db.delete(questionBank).where(and(eq(questionBank.id, entryId), eq(questionBank.ownerId, ownerId))).returning({ id: questionBank.id });
  return gone.length > 0;
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** GET /me/question-bank: the owner's entries, the latest used first, searched and filtered, with the parties to filter by. */
export async function listQuestionBank(ownerId: string, query: QuestionBankQuery, conn: Conn = db): Promise<QuestionBankResponse> {
  // Spelled out: inside a subquery drizzle would leave the column unqualified, and "id" would be the party's.
  const lastUsed = sql<Date | null>`(select max(p.starts_at) from ${questionBankUses} u join ${parties} p on p.id = u.party_id where u.entry_id = "question_bank"."id")`;
  const where = and(
    eq(questionBank.ownerId, ownerId),
    query.q ? ilike(questionBank.searchText, `%${escapeLike(query.q.toLowerCase())}%`) : undefined,
    query.format ? eq(questionBank.format, query.format) : undefined,
    query.partyId ? sql`exists (select 1 from ${questionBankUses} u where u.entry_id = "question_bank"."id" and u.party_id = ${query.partyId})` : undefined,
  );
  const rows = await conn.select({ id: questionBank.id, question: questionBank.question, lastUsed }).from(questionBank).where(where)
    .orderBy(sql`${lastUsed} desc nulls last`, desc(questionBank.createdAt), desc(questionBank.id)).limit(query.limit + 1).offset(query.offset);
  const page = rows.slice(0, query.limit);
  const uses = page.length ? await conn.select({ entryId: questionBankUses.entryId, id: parties.id, title: parties.title, startsAt: parties.startsAt })
    .from(questionBankUses).innerJoin(parties, eq(parties.id, questionBankUses.partyId))
    .where(inArray(questionBankUses.entryId, page.map((r) => r.id))).orderBy(desc(parties.startsAt)) : [];
  const partiesOf = new Map<string, BankParty[]>();
  for (const u of uses) partiesOf.set(u.entryId, [...(partiesOf.get(u.entryId) ?? []), { id: u.id, title: u.title, startsAt: u.startsAt.toISOString() }]);
  const entries: BankEntry[] = page.map((r) => {
    const all = partiesOf.get(r.id) ?? [];
    return { id: r.id, question: r.question as BankEntry["question"], uses: all.length, lastUsedAt: r.lastUsed ? new Date(r.lastUsed).toISOString() : null, parties: all.slice(0, BANK_ENTRY_PARTIES) };
  });
  return { entries, nextOffset: rows.length > query.limit ? query.offset + query.limit : null, parties: await bankParties(conn, ownerId) };
}

const FILTER_PARTIES = 50;

/** The owner's parties with questions in the bank, latest first: the filter's choices. */
async function bankParties(conn: Conn, ownerId: string): Promise<BankParty[]> {
  const rows = await conn.selectDistinct({ id: parties.id, title: parties.title, startsAt: parties.startsAt }).from(questionBankUses)
    .innerJoin(questionBank, eq(questionBank.id, questionBankUses.entryId)).innerJoin(parties, eq(parties.id, questionBankUses.partyId))
    .where(and(eq(questionBank.ownerId, ownerId), isNotNull(parties.startsAt))).orderBy(desc(parties.startsAt)).limit(FILTER_PARTIES);
  return rows.map((r) => ({ id: r.id, title: r.title, startsAt: r.startsAt.toISOString() }));
}
