# ADR 0018: Migrating from the current app

Status: proposed (7 Nov 2026; decisions on deactivated accounts and corner posts added 8 Nov; 28 Nov: bonus coins and questions not carried, ADR 0020; 10 Dec: email-code sign-in; 18 Dec: demographics and 18+ for cash; everyone signs in again, no session swap). Roadmap row 11b. **Cutover date: to be set** (the original target, Friday 20 November 2026, has passed). Facts in `docs/engineering/migration-findings.md`; counts refreshed from the live database on 18 Dec 2026.

## Context

The new app replaces the current one in both stores without a store release: the Capacitor shell loads `play.contestlyapp.com`, so the switch is changing what that domain serves (`current-app.md`). As at 18 Dec 2026, 23,412 people have accounts, ₦298,468 of cash (held by 1,407 accounts) and 403,546 bonus coins sit in wallets, 30 corners have followers, and people are signed in through Supabase sessions stored in the WebView. People sign in again once with their email (decided 18 Dec 2026), and no kobo of cash may be lost or invented. Bonus coins are not carried (decided 28 Nov 2026): the new app has no entry fees, their only use (ADR 0020).

## Status (18 Dec 2026)

Built and merged (oppygee, 11 and 16 Dec): `scripts/migrate-legacy.ts` imports accounts (email, handle, name, sign-up date), statuses (deactivated → banned, restricted → withdrawals frozen, running suspensions and chat bans), Google and Apple identities, and cash, in one transaction, reconciled to the kobo, a dry run unless `--commit`, safe to re-run; `scripts/migrate-legacy-corners.ts` imports corners, follows and posts. Gender, birth year and the under-18 flag were added on 18 Dec (demographics). On 19 Dec: the old app's withdrawal holds arrive as withdrawal blocks (ADR 0022), and the members of the 3 cases confirmed as farming arrive banned as well (`legacy_farming`, the case id as the note, logged as the system, listed in the report). On 22 Dec, after cutover: `scripts/migrate-legacy-devices.ts` carries push tokens (the old `device_tokens`, seen in the last 90 days by default, onto the imported accounts; guests', deleted accounts', brands' and anything the new app already registered are left out), a dry run unless `--commit`.

Still to build:

| Piece | Section |
|---|---|
| Firebase users created in bulk before cutover | 2 |
| Cutover-day sign-in load: per-IP limits on codes and guest sessions checked and raised | 4 |
| Referral codes and referrals (attribution only) | 1 |
| Notification preferences (push tokens: built 22 Dec, `scripts/migrate-legacy-devices.ts`) | 1 |
| Interests as About you lanes; avatars | 1 |
| Old-app Paystack webhooks parked and replayable | 6 |
| The import report (bonus left behind, skipped posts, under-18 accounts with cash) | 3, 9 |

## Steps to cutover

| # | Step | Who | Done when |
|---|---|---|---|
| 1 | Full database export access from Lovable Cloud (a connection string or the service role key) | Solomon | oppygee can restore a full copy |
| 2 | Decide the ID verifications (§10); the V2 admins are decided (19 Dec 2026: roles given in the console by a super admin) | Solomon | written here |
| 3 | Staging deployed (roadmap row 12), then production | Solomon + Claude Code | smoke passes on both |
| 4 | Money-safety import pieces: withdrawal blocks, payout holds, linked cases, the 3 farming bans; the import report | oppygee | dry run reports them, reconciled |
| 5 | Firebase users created in bulk | oppygee | all imported accounts have a Firebase user on staging |
| 6 | Referrals, push tokens and notification preferences, interests, avatars | oppygee | in the dry run report (can follow a day after cutover if needed) |
| 7 | Old-app Paystack webhooks parked and replayable; per-IP limits on codes and guest sessions checked and raised | Claude Code | tests and a staging check |
| 8 | Old app: the three freeze switches and the T−24h banner and push | Lovable change | tried on the old app's preview |
| 9 | Dry run 1 on staging from a real snapshot | oppygee | reconciled; problems fixed |
| 10 | Dry run 2, clean and inside four hours; a code reaches a hidden-Apple-email account | oppygee + Solomon | go decision, cutover date set |
| 11 | Cutover: the runbook in §6 | everyone | the T+24h reconciliation passes |

The money-safety pieces (step 4) and the two dry runs are not skipped to make a date: a bad import loses or invents cash.

## Decision

### 1. What carries over

| Old app | New app |
|---|---|
| auth user + profile | a `users` row with `legacy_id` (the Supabase user id), verified email, handle from `username` (clashes and names the filter refuses get a suffix and a rename prompt), avatar, interests as About you lanes, created_at |
| auth identities (email 14,991, Google 7,100, Apple 1,659; 718 Apple accounts use a private relay email) | `user_identities` by provider and external id (Google and Apple `sub`; same Apple team, so Apple ids stay stable) |
| `withdrawable_points` | **cash**, 1 point = ₦1 = 100 kobo |
| `enrollment_points − withdrawable_points` | **not carried** (bonus coins, decided 28 Nov 2026). Never withdrawable, and nothing to spend them on in the new app |
| `points`, levels, streaks, loto | not carried (lifetime score and retired features) |
| open `pnd` restrictions (151) | a withdrawal block (`withdrawal_blocks`, ADR 0022) with the old required action and reason, cleared by two admins |
| pending or rejected `payout_account_holds` (147 open); members of linked withdrawal cases (11) under review or confirmed as farming | withdrawal blocks (ADR 0022). The 3 cases confirmed as farming also arrive **banned** (category `legacy_farming`, the old case as the reason; decided 18 Dec 2026), cash frozen as every ban does |
| `chat_banned_until` in the future | a chat timeout until that time |
| `restricted` status | as above, from its restrictions; one with no open restriction gets a block of its own (ADR 0022). Never the payments freeze |
| `deactivated` (50, closed by admins) | **banned** accounts (category `legacy_admin_closure`, with the old reason in the admin note). Their cash is still imported, into a frozen wallet as every ban does (ADR 0014), with a withdrawal block so an unban alone doesn't release it (ADR 0022); nothing is confiscated |
| `referral_code`, `referrals` (6,929) | the code on the account; referrals as attribution records only, no rewards (decided 5 Nov) |
| 30 corners, 624 follows | corners unlocked as granted (reason "carried over from the current app"); `is_official` carried as the official tick (`corners.official`, logged as the system with the reason "official in the current app"); `arena` (The Arena, the retired Payout Challenge's corner) left out with its follows and posts, and listed in the report, so 29 arrive; follows with alerts off where `muted`; lane, bio, slug; accent mapped to the nearest `CORNER_COLORS` |
| Contestly_HQ (contestly070@gmail.com, owner of the official corner `contestly`) | the **platform brand** "Contestly" (decided 19 Dec 2026; ADR 0017 amendment): handle `contestly`, a verified brand account nobody signs in as (no email, no Google or Apple sign-in; the old id is kept so the corners import gives it its corner, official), `brands.is_platform`; its cash (₦0 today) carried like anyone's; no team at import (super admins add one in the console). `npm run contestly:brand` makes the same on staging and fresh databases |
| corner posts (556) | **carried as text posts**, with their original dates, without reactions or replies (decided 8 Nov), so corners don't open empty. Posts that fail the name and safety filter are left out and listed in the report |
| `device_tokens` (7,605; 1,184 seen in the last 30 days) | `device_tokens` with platform, install id and permission state, so nudges reach people on day one. The tokens belong to the shell's own Firebase project, contest-app-6aeb3, not the sign-in project contestly-85a7e (corrected 22 Dec 2026): pushes go through it with its own service account (`PUSH_FIREBASE_PROJECT_ID`, `PUSH_FIREBASE_SERVICE_ACCOUNT_JSON`) |
| notification preferences | mapped onto the six nudge toggles, defaulting on |

Not carried: bonus coins, the question bank (~106k), existing promo codes, referral rewards and welcome bonuses, the old chat rooms and bots, campaigns, influencer and Instagram data, host challenge metrics, the old Payout Challenge state, and history (the old `transactions` stay readable in the old database for support).

### 2. Firebase accounts are created in bulk, not at first sign-in

Every imported account gets its Firebase user created ahead of cutover with the Admin SDK's bulk import, using our user id as the uid, in the Firebase project used for sign-in. A first sign-in then mints a custom token for an existing uid, which doesn't count against Firebase's 100-new-accounts-per-hour-per-IP limit. That limit would otherwise block thousands of people on shared carrier IPs on cutover day.

### 3. Money: opening cash balances, reconciled to the kobo

- Each account with cash gets one opening ledger entry from the platform's `platform_funds` account (scope `legacy_migration`), keyed `migration:<legacy id>:cash`, so a re-run moves nothing. No bonus entries are written.
- The import refuses to finish unless the total equals the snapshot exactly: total cash = Σ `withdrawable_points` × 100 kobo, and the per-account count of mismatches is zero. Any open `account_liens` at snapshot become a hold on that cash.
- The `legacy_migration` scope's balance equals minus the imported total; an invariant checks it, and it never changes after cutover.
- The report records the bonus left behind (total and accounts) for support, so a question about missing coins has an answer.
- No money moves in the old app after the snapshot.
- People are told before the switch, in the T−24h banner and push, that bonus coins don't carry over and cash does.

### 4. Signing in after the switch (changed 18 Dec 2026)

- **Everyone signs in again** with the email code; there is no session swap. The old Supabase session is not read or exchanged, and there is no `POST /auth/legacy-exchange`. Supabase auth is retired at cutover.
- A person enters their email, gets a 6-digit code and lands on their imported account by verified email (every imported account has one). Passwords aren't carried.
- **Sign-in at launch is the email code only** (decided 10 Dec 2026). Google and Apple stay built but are switched off by admin config (`signInMethods`); turning Google on requires Apple on too (App Store rule 4.8). Google users sign in with their Google email. Apple users who hid their email have a `@privaterelay.appleid.com` address (718 accounts): our sending addresses (ZeptoMail and Brevo) are registered with Apple's Private Email Relay in the Pecunia developer account (done 18 Dec 2026; check a code reaches a hidden-Apple-email account on staging), and the email screen tells them to use their Apple email if they signed up with Apple. Google and Apple ids are still imported, ready for when those buttons come back.
- **Cutover-day load:** most active users (1,320 opened the app in the last 30 days) sign in within hours, many behind shared mobile-network IPs. Before cutover, check the per-IP limits on code sends and guest sessions against that, and that the email code works when Firebase refuses an anonymous session; raise the limits for the first days if needed. The old app's banner and push say people will sign in again with their email.

### 5. What's in flight at the switch

Cleared **in the old app, with its own functions, before the snapshot**, so the snapshot is final:
- **New contest and party entries stop 24 hours before.** Paid contests and parties already running are allowed to finish; anything unfinished at the freeze is cancelled and refunded by the old app's refund functions.
- **Withdrawals stop 6 hours before.** Every request is drained to a final state (completed, failed and refunded, or rejected).
- **Top-ups stop 1 hour before.** Pending top-ups are verified one last time; anything unresolved is listed for manual reconciliation.

### 6. Cutover runbook (date to be set)

1. T−24h: freeze entries; banner in the old app ("Contestly is getting an upgrade on <day>. Your cash comes with you; bonus coins don't. Sign in again with your email"); push to everyone.
2. T−6h: freeze withdrawals; drain.
3. T−1h: freeze top-ups; the old app goes read-only (maintenance screen).
4. T0: take the snapshot (a consistent export of the tables in section 1).
5. Import into production; bulk-create Firebase users; run reconciliation. **Go/no-go gate:** cash totals match, invariants pass, smoke passes on production with an imported test account, and five known accounts are spot-checked by hand.
6. **Go:** point the Paystack webhook at the new API; switch `play.contestlyapp.com` to the new build; lift the freeze in the new app.
7. **No-go:** serve the old build again and lift its freezes. Nothing has been written to the new system that matters, because the old app was read-only.
8. T+1h, T+24h: reconcile again. Watch alerts, sign-in failures, code sends and rate-limit refusals.

A Paystack webhook carrying an old app reference that reaches the new API is stored and raised as an alert; an admin replays it into the imported balance through the normal verify path.

### 7. Rehearsals

Two full dry runs on staging from a real snapshot before cutover, each ending with reconciliation and a timed runbook. The second must be clean and inside a four-hour window.

### 8. Questions

Not imported (decided 28 Nov 2026, ADR 0020): the new app has no question bank; hosts write every question.

### 9. Demographics and the age rule (decided 18 Dec 2026)

- **Carried:** gender (3,468 answered: male 3,243, female 200, undisclosed 25 → "Prefer not to say") and birth year (3,520 answered) as at 18 Dec 2026. The old app's state and city columns were never filled, so nothing comes from them. Anyone who already answered isn't asked again.
- **In V2 onboarding:** one optional screen after About you ("A bit about you": gender, date of birth, state from the 36 states, FCT and "Outside Nigeria"), skippable, editable in Me, asked once more later for those who skipped (twice at most in total). Private: never on a profile or shown to other players; used only in aggregate; cleared on account deletion.
- **18+ for cash (option 1):** under-18s and people who haven't given a date of birth can play free parties and the Climb, but can't join a prize party, host one, receive a weekly Climb cash prize or withdraw until they confirm a date of birth showing 18+. Self-declared. A migrated birth year that makes someone clearly 19+ counts; anyone who might be 18 this year confirms their full date of birth at the first cash action.
- **The 164 imported accounts whose birth year makes them under 18 (as at 18 Dec 2026):** imported like any other, flagged for admin review; any cash they hold is carried and an admin decides case by case (pay out, or freeze until 18). The import report lists them.

### 10. Still to decide

- **ID verifications (38: 20 approved, 4 pending, 14 rejected, with ID documents and selfies).** Proposed: not migrated (V2 has no identity check); the 4 pending decided in the old app before cutover; documents deleted when the old database is retired.
- ~~**Admins (7 admins, 2 superadmins, 8 headmasters).**~~ Answered 19 Dec 2026: nobody's old admin standing is carried. V2 has two roles, admin and super admin (`users.admin_role`); super admins come from `SUPER_ADMIN_EMAILS` and give every other role in the console (Admins), logged with a reason. Headmasters have no V2 role.

## Consequences

- The import is a script in the services repo: `npm run migrate:legacy` reads a restored copy of the old database (`LEGACY_DATABASE_URL`), is a dry run unless `--commit`, and is safe to re-run; `migrate-legacy-corners.ts` imports corners. It ends with a reconciliation report.
- For §9 the importer maps the old profile's gender (male, female; undisclosed → prefer_not_to_say) and birth year (`birth_year`), sets `demographics_asked_count` to the maximum for anyone who answered either so they aren't asked again, and flags each account under 18 by birth year: listed in the import report, and one holding cash raises a warning alert (`migration.minor_with_cash`) in the import's transaction for an admin to decide. Built and merged 18 Dec 2026.
- The API gains a legacy-reference parking path for Paystack webhooks.
- The old app needs three switches before the day (freeze entries, freeze withdrawals, read-only), which may need a small Lovable change.
- Personal data moves between systems; the export is encrypted at rest and in transit, kept only on the machines that need it, and deleted after the second post-cutover reconciliation.

## Open questions

1. **How we get a full, consistent export.** The current database is Lovable Cloud's Supabase. Read-only queries work through Lovable; a full export needs either a database connection string or the service role key, or an export function inside the current app.
2. **The cutover date.**
