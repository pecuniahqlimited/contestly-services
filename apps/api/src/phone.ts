/**
 * The optional phone number (ADR 0006): verified by Firebase SMS on a secondary app instance and sent as
 * that ID token; never linked to the account, never a way to sign in, never shown. Contacts are matched
 * by HMAC over the app's SHA-256 of each number, against people who added a number; nothing sent is kept.
 * All of it sits behind app_config "phone" (off at launch, 18 Dec 2026): off, adding a number and matching
 * contacts answer 404 `phone_disabled`; the contacts already matched stay readable (GET /me/contacts).
 */
import { and, asc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { contactMatches, db, getPhoneConfig, liveUser, notBlockedWith, recordContactMatches, userByIdentity, users, type User } from "@contestly/db";
import { deleteFirebaseUser, verifyIdToken } from "@contestly/auth";
import { CONTACT_HASHES_PER_DAY, CONTACT_SYNCS_PER_DAY, PHONE_DISABLED, lagosDay, normalisePhone, phoneHash } from "@contestly/shared";
import { httpError } from "./httpError.js";
import { limit } from "./redis.js";
import { phoneHmac } from "./signin/secrets.js";
import { personColumns } from "./people.js";

/** The SMS check must be this recent: an old phone token proves nothing about today. */
const PHONE_CHECK_MAX_AGE_SECONDS = 10 * 60;
const DAY_SECONDS = 24 * 3600;

/** 404 `phone_disabled` unless an admin has the phone switched on: the app can't verify a number (or send an SMS) by accident. */
export async function assertPhoneOn() {
  if (!(await getPhoneConfig()).enabled) throw httpError(404, PHONE_DISABLED);
}

export async function addPhone(me: User, idToken: string) {
  await assertPhoneOn();
  const t = await verifyIdToken(idToken);
  if (!t?.phone_number) throw httpError(400, "invalid_phone_token");
  if (Date.now() / 1000 - t.auth_time > PHONE_CHECK_MAX_AGE_SECONDS) throw httpError(400, "phone_check_too_old");
  const phone = normalisePhone(t.phone_number);
  if (!phone) throw httpError(400, "invalid_phone_token");
  const hmac = phoneHmac(await phoneHash(phone));
  const [taken] = await db.select({ id: users.id }).from(users).where(and(eq(users.phoneHmac, hmac), ne(users.id, me.id)));
  if (taken) throw httpError(409, "phone_in_use");
  await db.update(users).set({ phone, phoneVerifiedAt: new Date(), phoneHmac: hmac }).where(eq(users.id, me.id));
  // The phone check signed in a throwaway Firebase user; it isn't an account, so don't keep it.
  if (!(await userByIdentity("firebase", t.uid))) {
    await deleteFirebaseUser(t.uid).catch((e) => console.warn(`[phone] couldn't delete the phone-check user ${t.uid}:`, e));
  }
  return { phoneAdded: true };
}

/** People among the viewer's contacts who added a number, recorded as contacts. Capped per request (schema) and per Lagos day. */
export async function matchContacts(me: User, hashes: string[]) {
  await assertPhoneOn();
  const day = lagosDay();
  await limit("contacts:syncs", `${me.id}:${day}`, CONTACT_SYNCS_PER_DAY, DAY_SECONDS, "contacts_limit");
  await limit("contacts:hashes", `${me.id}:${day}`, CONTACT_HASHES_PER_DAY, DAY_SECONDS, "contacts_limit", hashes.length);
  const hmacs = [...new Set(hashes)].map(phoneHmac);
  const rows = await db.select(personColumns).from(users)
    .where(and(inArray(users.phoneHmac, hmacs), eq(users.isGuest, false), eq(users.isSystem, false), ne(users.id, me.id), liveUser));
  // Kept (not the numbers sent, only who matched): contacts are your people and can message you directly (ADR 0012).
  await recordContactMatches(me.id, rows.map((r) => r.id));
  return { matches: rows };
}

/**
 * Your matched contacts on Contestly, either way, played or not (GET /me/contacts). Never a deleted or banned
 * account, nor one blocked either way: this list is who you can invite.
 */
export async function myContacts(me: User) {
  const theirs = db.select({ id: contactMatches.contactUserId }).from(contactMatches).where(eq(contactMatches.userId, me.id));
  const mine = db.select({ id: contactMatches.userId }).from(contactMatches).where(eq(contactMatches.contactUserId, me.id));
  const contacts = await db.select(personColumns).from(users)
    .where(and(or(inArray(users.id, theirs), inArray(users.id, mine)), ne(users.id, me.id), eq(users.isGuest, false), liveUser, isNull(users.bannedAt), notBlockedWith(me.id, users.id)))
    .orderBy(asc(users.displayName), asc(users.handle));
  return { contacts };
}
