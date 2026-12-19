# ADR 0022: Withdrawal blocks carried over from the old app

Status: accepted (19 Dec 2026; 19 Dec: confirmed farming members are also banned, per ADR 0018). Amends ADR 0018 §1 (holds and restrictions, the restricted status, deactivated accounts' cash). Roadmap row 11b.

## Context

The old app held some people's withdrawals while letting them play. In the 19 Dec export:
- 151 open `pnd` restrictions: 93 waiting on an identity check, 57 on an email change, 1 on staff review;
- 26 pending and 91 rejected payout-account holds (bank accounts shared across users, unverified emails);
- 3 linked-withdrawal cases confirmed as farming (6 accounts) and 7 under review (11).

The profile's `restricted` status says little on its own: 92 accounts carry it, and most open restrictions sit on accounts it calls active. The first importer mapped `restricted` to `withdrawals_frozen_at`. That column is the payments freeze for a payout contradiction (ADR 0013), and resolving a contradiction lifts it. So it would have dropped about 60 blocked accounts, and could have released the others by accident.

Three decisions were made on 19 Dec:
1. A deactivated account's cash stays frozen.
2. The restricted accounts need fixing, from their restrictions.
3. A minor's cash stays locked until an admin approves it.

## Decision

1. **A table of its own**, `withdrawal_blocks` (migration 0079).
   - Each row is one reason from the old app: `source`, the old `ref`, the old `required_action` and a note for admins.
   - A row is keyed by (source, ref), so a re-run of the import adds nothing. Rows are never deleted.
   - While any of a person's blocks isn't cleared, `withdrawBlockReason()` refuses with `withdrawal_blocked` (through `withdrawContext()`). Play, joins and prizes are untouched.
2. **What becomes a block** (`migrate:legacy`):
   - every open `pnd` restriction (`legacy_restriction`);
   - `restricted` with no open restriction to say why (`legacy_restricted`);
   - a payout-account hold that is still pending, or was rejected (`legacy_payout_hold`);
   - a member of a linked-withdrawal case under review or confirmed as farming who wasn't released (`legacy_linked_case`);
   - under 18 by birth year and holding cash (`legacy_minor`): held even after they turn 18, until cleared;
   - deactivated and holding cash (`legacy_deactivated`): the ban already freezes the wallet, and the block keeps an unban alone from releasing it.

   Approved holds and cleared cases don't block. A released member of any case is neither blocked nor banned.
5. **Confirmed farming members are also banned** (ADR 0018 §1, decided 18 Dec 2026). A member of a case confirmed as
   farming, not released, gets the `legacy_linked_case` block and a ban, through `banUserIn()` (the one ban path),
   logged as the system:
   - category `legacy_farming` (not a report reason, so the banned screen names no category);
   - the admin note is the old case id ("Old app linked-withdrawal case <id>: confirmed farming (migration)");
   - their cash is carried, into a wallet the ban freezes (ADR 0014); an unban alone doesn't release it, since the block stays until two admins clear it;
   - the import refuses to ban an admin here (it stops, as for a deactivated account whose email is an admin's).

   A case still under review only blocks. The import's report lists every account banned this way (old id, new id, handle, case).
3. **Clearing takes two admins**, the same as clearing a linked payment issue (ADR 0013):
   - an admin with `payments.finalize` asks with a reason (`POST /admin/payments/withdrawal-blocks/:id/clear`, 202). The block still blocks;
   - a different admin confirms (`…/confirm`). Neither may be the account holder;
   - each block is cleared on its own, and both steps are logged;
   - open requests appear in `GET /admin/payments/pending` as `withdrawal_block_clear`;
   - `GET /admin/payments/withdrawal-blocks` lists blocks by person, source or status (`payments.view`).
4. **The importer no longer touches `withdrawals_frozen_at`.**

## Consequences

- An admin sees why each block exists, without the old database.
- Blocks are cleared one at a time. A person with three blocks needs three clears, which is deliberate: each reason gets checked.
- Confirmed farming accounts are banned as well as blocked (ADR 0018). Lifting either is its own decision: an unban, and the two-admin clear of the block.
- Rejected holds block (91 in the export); if that proves too strict, clear them in the console rather than changing the import.
- Nothing creates a block after the import. If admins later need to place one by hand, that's a new endpoint, a tightening that one admin can do.
