# ADR 0018: Migrating from the current app

Status: proposed (7 Nov 2026; decisions on deactivated accounts and corner posts added 8 Nov; 28 Nov: bonus coins and questions not carried, ADR 0020). Roadmap row 11b. **Cutover date: to be set** (the original target, Friday 20 November 2026, has passed). Facts in `docs/engineering/migration-findings.md`.

## Context

The new app replaces the current one in both stores without a store release: the Capacitor shell loads `play.contestlyapp.com`, so the switch is changing what that domain serves (`current-app.md`). About 23,240 people have accounts, ₦302,235 of cash and 392,897 bonus coins sit in wallets, 29 corners have followers, and people are signed in through Supabase sessions stored in the WebView. Nobody should have to sign in again, and no kobo of cash may be lost or invented. Bonus coins are not carried (decided 28 Nov 2026): the new app has no entry fees, their only use (ADR 0020).

## Decision

### 1. What carries over

| Old app | New app |
|---|---|
| auth user + profile | a `users` row with `legacy_id` (the Supabase user id), verified email, handle from `username` (clashes and names the filter refuses get a suffix and a rename prompt), avatar, interests as About you lanes, created_at |
| auth identities (email 14,862, Google 7,054, Apple 1,653) | `user_identities` by provider and external id (Google and Apple `sub`; same Apple team, so Apple ids stay stable) |
| `withdrawable_points` | **cash**, 1 point = ₦1 = 100 kobo |
| `enrollment_points − withdrawable_points` | **not carried** (bonus coins, decided 28 Nov 2026). Never withdrawable, and nothing to spend them on in the new app |
| `points`, levels, streaks, loto | not carried (lifetime score and retired features) |
| open `pnd` restrictions | a withdrawal block (`withdrawal_blocks`, ADR 0022) with the old required action and reason, cleared by two admins |
| pending or rejected `payout_account_holds`; members of linked withdrawal cases under review or confirmed as farming | withdrawal blocks (ADR 0022) |
| `chat_banned_until` in the future | a chat timeout until that time |
| `restricted` status | as above, from its restrictions; one with no open restriction gets a block of its own (ADR 0022). Never the payments freeze |
| `deactivated` (46, closed by admins) | **banned** accounts (category `legacy_admin_closure`, with the old reason in the admin note). Their cash is still imported, into a frozen wallet as every ban does (ADR 0014), with a withdrawal block so an unban alone doesn't release it (ADR 0022); nothing is confiscated |
| `referral_code`, `referrals` | the code on the account; referrals as attribution records only, no rewards (decided 5 Nov) |
| 29 corners, follows | corners unlocked as granted (reason "carried over from the current app"); the two official ones flagged as such; follows with alerts off where `muted`; lane, bio, slug; accent mapped to the nearest `CORNER_COLORS` |
| corner posts (343) | **carried as text posts**, with their original dates, without reactions or replies (decided 8 Nov), so corners don't open empty. Posts that fail the name and safety filter are left out and listed in the report |
| `device_tokens` (9,029) | `device_tokens` with platform, install id and permission state, so nudges reach people on day one |
| notification preferences | mapped onto the six nudge toggles, defaulting on |

Not carried: bonus coins, the question bank (~107k), existing promo codes, referral rewards and welcome bonuses, the old chat rooms and bots, campaigns, influencer and Instagram data, host challenge metrics, the old Payout Challenge state, and history (the old `transactions` stay readable in the old database for support).

### 2. Firebase accounts are created in bulk, not at first sign-in

Every imported account gets its Firebase user created ahead of cutover with the Admin SDK's bulk import, using our user id as the uid, in the Firebase project used for sign-in. A first sign-in then mints a custom token for an existing uid, which doesn't count against Firebase's 100-new-accounts-per-hour-per-IP limit. That limit would otherwise block thousands of people on shared carrier IPs on cutover day.

### 3. Money: opening cash balances, reconciled to the kobo

- Each account with cash gets one opening ledger entry from a `migration_opening` platform account, keyed `migration:<legacy id>:cash`, so a re-run moves nothing. No bonus entries are written.
- The import refuses to finish unless the total equals the snapshot exactly: total cash = Σ `withdrawable_points` × 100 kobo, and the per-account count of mismatches is zero. Any open `account_liens` at snapshot become a hold on that cash.
- The `migration_opening` account's balance equals minus the imported total; an invariant checks it, and it never changes after cutover.
- The report records the bonus left behind (total and accounts) for support, so a question about missing coins has an answer.
- No money moves in the old app after the snapshot.
- People are told before the switch, in the T−24h banner and push, that bonus coins don't carry over and cash does.

### 4. Keeping people signed in

- The new app, on the same origin, reads the Supabase session from `localStorage` (`sb-<ref>-auth-token`).
- It sends it once to `POST /auth/legacy-exchange`. The API checks it with Supabase (the access token, or a refresh if it has expired), finds the imported account by `legacy_id`, and returns a custom token for it. The app signs in to Firebase, then deletes the old key. A banned account gets the banned screen, as with any sign-in.
- Without a valid session, people sign in with the email code or Google/Apple and land on their imported account by verified email or provider id. Passwords aren't carried.
- The exchange stays open for **60 days**, then the endpoint is switched off and Supabase auth is retired.

**Sign-in at launch is the email code only** (decided 10 Dec 2026). Google and Apple stay built but are switched off by admin config (`signInMethods`); turning Google on requires Apple on too (App Store rule 4.8). Every imported account has a confirmed email, so the code reaches everyone, Google users included. Apple users who hid their email have a `@privaterelay.appleid.com` address: our sending addresses (ZeptoMail and Brevo) are registered with Apple's Private Email Relay in the Pecunia developer account before cutover, or their codes never arrive, and the email screen tells them to use their Apple email if they signed up with Apple. Importing Google and Apple identities needs no Google or Apple credentials; it copies the provider ids from Supabase, ready for when those buttons come back.

### 5. What's in flight at the switch

Cleared **in the old app, with its own functions, before the snapshot**, so the snapshot is final:
- **New contest and party entries stop 24 hours before.** Paid contests and parties already running are allowed to finish; anything unfinished at the freeze is cancelled and refunded by the old app's refund functions.
- **Withdrawals stop 6 hours before.** Every request is drained to a final state (completed, failed and refunded, or rejected).
- **Top-ups stop 1 hour before.** Pending top-ups are verified one last time; anything unresolved is listed for manual reconciliation.

### 6. Cutover runbook (date to be set)

1. T−24h: freeze entries; banner in the old app ("Contestly is getting an upgrade on <day>. Your cash comes with you; bonus coins don't"); push to everyone.
2. T−6h: freeze withdrawals; drain.
3. T−1h: freeze top-ups; the old app goes read-only (maintenance screen).
4. T0: take the snapshot (a consistent export of the tables in section 1).
5. Import into production; bulk-create Firebase users; run reconciliation. **Go/no-go gate:** cash totals match, invariants pass, smoke passes on production with an imported test account, and five known accounts are spot-checked by hand.
6. **Go:** point the Paystack webhook at the new API; switch `play.contestlyapp.com` to the new build; turn on the session exchange; lift the freeze in the new app.
7. **No-go:** serve the old build again and lift its freezes. Nothing has been written to the new system that matters, because the old app was read-only.
8. T+1h, T+24h: reconcile again. Watch alerts, sign-in failures and the exchange rate.

A Paystack webhook carrying an old app reference that reaches the new API is stored and raised as an alert; an admin replays it into the imported balance through the normal verify path.

### 7. Rehearsals

Two full dry runs on staging from a real snapshot before cutover, each ending with reconciliation and a timed runbook. The second must be clean and inside a four-hour window.

### 8. Questions

Not imported (decided 28 Nov 2026, ADR 0020): the new app has no question bank; hosts write every question.

### 9. Demographics and the age rule (decided 18 Dec 2026)
- Carried: gender (3,468 answered: male 3,243, female 200, undisclosed 25 → "Prefer not to say") and birth year (3,520 answered) as at 18 Dec 2026. The old app's state and city columns were never filled, so nothing comes from them. Anyone who already answered isn't asked again.
- In V2 onboarding: one optional screen after About you ("A bit about you": gender, date of birth, state from the 36 states, FCT and "Outside Nigeria"), skippable, editable in Me, asked once more later for those who skipped (twice at most in total). Private: never on a profile or shown to other players; used only in aggregate; cleared on account deletion.
- 18+ for cash: under-18s and people who haven't given a date of birth can play free parties and the Climb, but can't join a prize party, host one, receive a weekly Climb cash prize or withdraw until they confirm a date of birth showing 18+. Self-declared. A migrated birth year that makes someone clearly 19+ counts; anyone who might be 18 this year confirms their full date of birth at the first cash action.
- The 164 imported accounts whose birth year makes them under 18 (as at 18 Dec 2026): imported like any other, flagged for admin review; any cash they hold is carried and an admin decides case by case (pay out, or freeze until 18). The import report lists them.

## Consequences

- The import is a script in the services repo (`npm run migrate:legacy -- --snapshot <path> [--dry-run]`), idempotent, with a reconciliation report.
- For §9 the importer maps the old profile's gender (male, female; undisclosed → prefer_not_to_say) and birth year (`birth_year` or `year_of_birth`; a value it doesn't recognise isn't carried and is counted), sets `demographics_asked_count` to the maximum for anyone who answered either so they aren't asked again, and flags each account under 18 by birth year: listed in the import report, and one holding cash raises a warning alert (`migration.minor_with_cash`) in the import's transaction for an admin to decide. Built 18 Dec 2026 (branch `demographics`).
- The API gains `POST /auth/legacy-exchange` and a legacy-reference parking path for Paystack webhooks.
- The old app needs three switches before the day (freeze entries, freeze withdrawals, read-only), which may need a small Lovable change.
- Personal data moves between systems; the export is encrypted at rest and in transit, kept only on the machines that need it, and deleted after the second post-cutover reconciliation.

## Open questions

1. **How we get a full, consistent export.** The current database is Lovable Cloud's Supabase. Read-only queries work through Lovable; a full export needs either a database connection string or the service role key (also needed for the session exchange to refresh sessions), or an export function inside the current app.
2. **The cutover date.**
