# Migration from the current app: what's there (read 5 Nov 2026)

Read-only look at the current app's Supabase database (Lovable project "Contestly", 3706c3c6-…), for roadmap row 11b. Aggregates, schema and database functions only; no personal data was copied. Feeds ADR 0018.

## Accounts
- **23,240 auth users**, 23,239 profiles. Every auth user has a confirmed email.
- Sign-in identities: **email 14,862, Google 7,054, Apple 1,653** (some accounts have more than one).
- Status: 23,107 active, 86 restricted, 46 deactivated.
- Recently signed in (Supabase `last_sign_in_at`, which undercounts because token refreshes don't update it): 360 in 30 days, 46 in 7. `app_open_daily` is the better activity source.
- Profile fields worth carrying: username (→ handle; there's a rename log and a `username_rename_required` flag), avatar_id, interests, created_at, referral code and referrer, notification preferences (map roughly onto the six nudge toggles), `chat_banned_until`. Streaks and levels are not carried (the new streak is the Climb).

## Money: resolved from the database functions
- **1 point = ₦1** (`app_settings.naira_per_point = 1`; withdrawals pay 100 kobo per point).
- **`enrollment_points` is the spendable balance** (cash and bonus together). **`withdrawable_points` is the cash part of it**: every cashable credit (`credit_cashable_coins`: top-ups, prizes, party refunds and host cuts) adds to both; bonus credits (referral rewards, welcome bonuses) add to `enrollment_points` only; withdrawals and party entries take from both. Party entries are paid from cash only.
- **`points` is not a balance.** It's a lifetime score, optionally bumped on credits. It doesn't migrate as money.
- Checked: `withdrawable_points` ≤ `enrollment_points` for every account, and no balance is negative.
- So the mapping is:
  - **cash = `withdrawable_points`**: ₦302,235 in total, held by 1,359 accounts;
  - **bonus coins = `enrollment_points` − `withdrawable_points`**: 392,897 coins, held by 13,408 accounts;
  - total spendable ₦695,153.
- **Bonus coins are not migrated** (decided 28 Nov 2026): with entry fees off (ADR 0020) they'd have no use. Only cash carries over; people are told before the switch (ADR 0018).
- `account_liens` (ring-fenced cash) is empty today; check again at cutover.
- `transactions` (~194k rows) is the history; `balance_mutation_audit` (~182k) records every balance change with before and after values, and is what to reconcile against.
- Withdrawals: 2,135 completed, 1,309 failed, 107 rejected, 3 cancelled, 1 reversed, 1 approved, none processing. Drain to final states before cutover.
- Top-ups: `topup_attempts` (5,700) and `paystack_webhook_events` (5,769). **Paystack has one webhook URL per account**: at cutover it moves to the new API, and anything in flight on the old app is reconciled first.
- Bank accounts: `bank_account_resolutions` stores only a hash and the last 4 digits, so recipients can't be recreated; people re-add their bank on first withdrawal.

## Holds and restrictions (carry over as blocks, not dropped)
- `account_restrictions`: **137 open "pnd"** (post-no-debit: withdrawals blocked, play allowed), 29 resolved, 17 expired suspensions.
- `payout_account_holds`: 120 (bank-account conflicts across users, unverified emails).
- `linked_withdrawal_cases` and `risk_*` tables (risk signals, identity links).
- Open PNDs map to a withdrawal block with the old reason and a note for admins; pending and rejected payout holds and members of open linked cases do too (ADR 0022).
- **19 Dec export** (`contestly_261219.backup`, the one the import uses): 23,412 accounts; ₦298,368 cash across 1,404 holders (active ₦230,388; restricted 92 accounts, ₦52,513; deactivated 50 accounts, ₦15,467); 151 open pnd (identity_verification 93, email_change 57, staff_review 1; by source manual, payout_farming, system, linked_withdrawal_case); payout holds pending 26 (₦22,532), approved 30, rejected 91; linked cases confirmed_farming 3 (6 accounts), pending_review 7 (11), cleared 1; liens 0; 164 under 18 by birth year, 21 holding cash. Restoring it needs `create schema auth` first and pg_restore 18.

## Referrals (codes keep working; no rewards)
- Every profile has a `referral_code`; links are `/r/` and `/ref/` (already Android app links, served by the web app on iOS).
- Today the referrer is paid bonus coins on the referred person's first contest, on a 10-step cycle, and the new player gets a welcome bonus.
- **Decided 5 Nov: the new app has a simple referral system only.** Everyone keeps their code, `/r/` and `/ref/` links keep working, and a sign-up through a code records who referred them. **No rewards and no welcome bonus** for now.
- 6,907 referrals (3,877 completed, 3,030 pending) carry over as attribution records only; pending ones don't complete into rewards.
- A referral from a host counts as "signed up from this host's invite" for corner unlocks (ADR 0012), under the same anti-farming rules.

## Corners
- **29 corners, 28 owners, 2 marked official**, 311 follows (some muted), 343 posts. **All 29 carry over unlocked** (decided 5 Nov), with their follows.
- Fields: slug, display name, lane, accent (colour, maps to the nearest `CORNER_COLORS`), bio, official flag (→ granted), dormant and paused flags.

## Games in flight at cutover
- Old scheduled contests: 1,797 "live", 25 scheduled, 1,292 drafts, 733 completed; **2,968 enrollments in live or scheduled contests**, 4 paid live contests. No equivalent in the new app: stop entries ahead of the switch, let paid ones finish, refund unfinished entry fees during migration.
- Parties (`mp_rooms`): 4 open, 1 in progress, 387 settled. Party escrow (`mp_escrow_ledger`) must be empty or refunded at cutover.

## Worth importing
- **Push tokens: 9,029** (Android 5,649, iOS 3,380; 2,777 seen in 30 days), with install ids. They belong to the store shell's own Firebase project, **contest-app-6aeb3**, not the sign-in project (contestly-85a7e; corrected 22 Dec 2026). The new app ships in the same shell, so carrying them over means nudges reach people on day one, as long as pushes are sent through contest-app-6aeb3 (`PUSH_FIREBASE_PROJECT_ID`, `PUSH_FIREBASE_SERVICE_ACCOUNT_JSON`).
- Climb word list: `payout_challenge_wordlist` (400).
- Questions (~107k): **not imported** (decided 28 Nov 2026, ADR 0020). Hosts write every question.

## Not carried
Loto, campaigns, influencer tables, Instagram, levels and decay, the old chat rooms and bots, the hall feed, host challenge metrics, existing promo codes (new ones will be made), referral rewards and welcome bonuses, the old Payout Challenge state (tiers, queue, weekly budget), the question bank, bonus coins.
