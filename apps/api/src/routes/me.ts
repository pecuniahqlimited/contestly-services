import type { FastifyInstance } from "fastify";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { canWithdraw, userAgeStatus, checkLanes, cleanName, cleanOptionalName, db, liveUser, playedWith, users, ledger, yourPeopleList } from "@contestly/db";
import { addEmailResponseSchema, addPhoneSchema, contactsMatchSchema, emailStartResponseSchema, emailStartSchema, emailVerifySchema, deleteAccountResponseSchema, deleteAccountSchema, deletionStatusSchema, guestNameSchema, privacySettingsSchema, upsertMeSchema, yourPeopleResponseSchema } from "@contestly/shared";
import { requireSession, requireUser } from "../auth.js";
import { httpError } from "../httpError.js";
import { addPhone, matchContacts, myContacts } from "../phone.js";
import { myParties } from "../myParties.js";
import { personColumns } from "../people.js";
import { publicUser } from "./users.js";

/** Name and face through the name filter (ADR 0014): a slur anywhere is refused; milder words are masked, but refused in a handle. */
/** The name filter on what people see, and lanes as the config spells them: offered ones, none twice, at most as many as are offered. */
async function cleanProfile<T extends { displayName: string; handle: string; bio?: string; interests?: string[] }>(body: T): Promise<T> {
  return {
    ...body, handle: await cleanName("handle", body.handle), displayName: await cleanName("displayName", body.displayName), bio: await cleanOptionalName("bio", body.bio),
    ...(body.interests ? { interests: await checkLanes(body.interests) } : {}),
  };
}
import { deleteAccount, deletionStatus } from "../accountDeletion.js";
import { withdrawContext } from "@contestly/payments";
import { startAddEmail, verifyAddEmail } from "../signin/addEmail.js";
import { watchCodeSends } from "../signin/emailCode.js";

/** People you've played with, at most this many. */
const PLAYED_WITH_LIMIT = 20;

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === "23505";

export async function meRoutes(app: FastifyInstance) {
  /** The session's own account. Guests get it too (isGuest), with an empty wallet: coins arrive at sign-up. */
  app.get("/me", async (req) => {
    const u = requireSession(req);
    return {
      ...publicUser(u), isGuest: u.isGuest, isAdmin: u.adminRole !== null, adminRole: u.adminRole, email: u.email, phoneAdded: !!u.phoneVerifiedAt,
      canWithdraw: canWithdraw(u, await withdrawContext(db, u)), wallet: await ledger.balances(u.id),
      // Whether cash is open to them (ADR 0018 §9), so lists can mark prize parties for under-18s; never the answers themselves.
      ageStatus: userAgeStatus(u),
      chatTimeoutUntil: u.chatTimeoutUntil && u.chatTimeoutUntil > new Date() ? u.chatTimeoutUntil.toISOString() : null,
    };
  });

  /**
   * Before deleting: what would stop it (cash, an unfinished party) and whether the re-verification is
   * fresh. Signing in again (email code, Google or Apple) to this account opens a 5-minute window.
   */
  app.get("/me/deletion", async (req) => deletionStatusSchema.parse(await deletionStatus(requireUser(req))));

  /**
   * Delete the account (ADR 0010): a soft delete, within the re-verification window. 403 reverify_required,
   * 409 cash_balance or active_party (with details.message). The session stops working (account_gone).
   */
  app.delete("/me", async (req) => {
    const me = requireUser(req);
    const { reason } = deleteAccountSchema.parse(req.body ?? {});
    return deleteAccountResponseSchema.parse(await deleteAccount(me, reason, req.log));
  });

  /** Name and face (and Me edits): display name, @handle, avatar, bio, interests. Signed-up accounts only. */
  app.post("/me", async (req) => {
    const me = requireUser(req);
    const body = await cleanProfile(upsertMeSchema.parse(req.body));
    try {
      const [u] = await db.update(users).set(body).where(eq(users.id, me.id)).returning();
      return { ...publicUser(u), wallet: await ledger.balances(u.id) };
    } catch (e) {
      if (isUniqueViolation(e)) throw httpError(409, "handle_taken");
      throw e;
    }
  });

  /** Me › Privacy: who can invite you to crews. */
  app.get("/me/privacy", async (req) => privacySettingsSchema.parse({ crewInvitesFrom: requireUser(req).crewInvitesFrom }));
  app.patch("/me/privacy", async (req) => {
    const [u] = await db.update(users).set(privacySettingsSchema.parse(req.body)).where(eq(users.id, requireUser(req).id)).returning();
    return privacySettingsSchema.parse({ crewInvitesFrom: u.crewInvitesFrom });
  });

  /** A guest's name for the free party they were invited to. */
  app.post("/me/guest", async (req) => {
    const me = requireSession(req);
    if (!me.isGuest) throw httpError(409, "not_a_guest");
    const displayName = await cleanName("displayName", guestNameSchema.parse(req.body).displayName);
    const [u] = await db.update(users).set({ displayName }).where(eq(users.id, me.id)).returning();
    return { ...publicUser(u), isGuest: true };
  });

  /**
   * Add an email to a signed-up account that has no verified one: a 6-digit code (the sign-in flow and its
   * limits), then the code. 409 email_in_use (another account's; never whose), email_already_verified.
   */
  app.post("/me/email/start", async (req) => {
    const sent = await startAddEmail(requireUser(req), emailStartSchema.parse(req.body).email, req.clientIp, app.limits);
    await watchCodeSends(app.limits.codeSendsAlertPerHour);
    return emailStartResponseSchema.parse(sent);
  });
  app.post("/me/email/verify", async (req) => {
    const { email, code } = emailVerifySchema.parse(req.body);
    return addEmailResponseSchema.parse(await verifyAddEmail(requireUser(req), email, code, req.clientIp, app.limits));
  });

  /** Add (or replace) the optional number, verified by SMS. One account per number. 404 `phone_disabled` while app_config "phone" is off. */
  app.post("/me/phone", async (req) => addPhone(requireUser(req), addPhoneSchema.parse(req.body).idToken));

  /** Which contacts are here: hashed numbers in, people who added a number out. The hashes aren't stored; who matched is (your people). 404 `phone_disabled` while the phone is off. */
  app.post("/me/contacts/match", async (req) => matchContacts(requireUser(req), contactsMatchSchema.parse(req.body).hashes));
  /** The contacts matched so far (either way), played or not: who a crew invite can reach. */
  app.get("/me/contacts", async (req) => myContacts(requireUser(req)));

  /** My people (ADR 0012, with accepted DMs since 22 Dec 2026), each with why they're mine. */
  app.get("/me/people", async (req) => yourPeopleResponseSchema.parse({ people: await yourPeopleList(requireUser(req)) }));

  /** Parties I host, play or am invited to, grouped invited / live / upcoming / recent, each with its last chat line. */
  app.get("/me/parties", async (req) => myParties(requireUser(req)));

  /** People I've finished a party with (the played-with read model): most parties together, then most recent. */
  app.get("/me/played-with", async (req) => {
    const me = requireUser(req);
    const other = sql<string>`case when ${playedWith.userA} = ${me.id} then ${playedWith.userB} else ${playedWith.userA} end`;
    const rows = await db.select({ ...personColumns, partiesTogether: playedWith.parties, lastPlayedAt: playedWith.lastPlayedAt })
      .from(playedWith).innerJoin(users, eq(users.id, other))
      .where(and(or(eq(playedWith.userA, me.id), eq(playedWith.userB, me.id)), eq(users.isSystem, false), eq(users.isGuest, false), liveUser))
      .orderBy(desc(playedWith.parties), desc(playedWith.lastPlayedAt))
      .limit(PLAYED_WITH_LIMIT);
    return rows.map((r) => ({ ...r, lastPlayedAt: r.lastPlayedAt.toISOString() }));
  });
}
