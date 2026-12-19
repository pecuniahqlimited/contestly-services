# Contestly Services Architecture

Oct 11, 2026 · @Solomon Amadi

## Shape of the system

Contestly is two repositories deployed independently: `contestly-app` (Expo mobile app, web admin and brand console) and `contestly-services` (four TypeScript backend processes sharing one Postgres and one Valkey). The app never ships with services and services never ship with UI; the contract between them is `packages/shared` (zod schemas, event names, queue names, kobo money helpers), published so the app repo generates a typed client from it.

Traffic enters through Cloudflare, then Caddy on the DigitalOcean droplet, which routes HTTPS to `api` and WebSockets to `realtime`. Everything stateful lives in DO managed Postgres (system of record, append-only ledger) and Valkey (live room state, presence, pub/sub, BullMQ queues, leaderboard sorted sets). The `worker` and `recsys` services never take client traffic directly; they are reached only through BullMQ queues and Valkey (pub/sub and shared keys); no service calls another over HTTP, not even `api`.

The rule that organises the split: `api` owns writes to the record, `realtime` owns the live round and chat, `worker` owns everything scheduled or retried, and `recsys` reads and ranks but never writes game state. There is no question engine (ADR 0020): every question is written by the party's host and kept with the party.

_Architecture diagram lives in the live doc: https://claude.ai/code/artifact/57da65e2-d8dc-46e7-a21f-0e13cd06813c_

Clients only ever reach `api` and `realtime`; `worker` and `recsys` are reached only through queues and Valkey, and all four share the same Postgres and Valkey. Realtime and worker meet in Valkey pub/sub, which is how a party status change travels worker → realtime → clients.

## Service inventory

Four services, one Dockerfile with an `APP` build arg, each its own process so any one can be scaled or rewritten alone.

| Service | Port | Owns | Talks to | Scaling |
| --- | --- | --- | --- | --- |
| `apps/api` (Fastify) | 4000 | Users, profiles, corners (page, search, follows, posts, unlock progress, the official tick; ADR 0012), the lanes config, brands + teams + verification, guest sessions for free-party invites, party create/discover/detail (title, lane, the host's own questions, pace, stakes, doors; ADR 0020), the party's questions for its host's team before start, templates, party join, leave and host cancel (every seat refunded, the host's prize and fee released), wallet and ledger reads, top-up intents, payout requests, Climb runs (start, round answers, server grading), Today's challenge attempts, Climb boards, messages history, device tokens and per-category nudge toggles, admin and brand console endpoints, Paystack webhooks | Postgres (writes), Valkey (cache, rate limits), BullMQ (enqueue), `recsys` (reads the Home/Parties rankings it precomputes into Valkey) | Stateless; N instances behind Caddy |
| `apps/realtime` (Colyseus) | 4001 | Party lobby presence, the live round (server-authoritative timing, answer intake, per-format graders, speed-weighted scoring, per-question leaderboard reveal), player flag tally and the void in the room (no replacement; voids and inappropriate flags go to the moderation queue), party chat in the party room and DMs, crews and Chats › Parties in a per-user inbox room (text, @mentions, emoji, voice-note pointers; ADR 0007), pushing party status changes to clients | Valkey (room state, presence, pub/sub from worker), Postgres (persist results at round end), `packages/game` for all rules | Horizontal via Valkey presence/driver; rooms pinned to one instance |
| `apps/worker` (BullMQ) | – | Party start-at-time or cancel-and-refund (too few players, or a set too short to play), settlement (prizes by place, the platform fee on a host's cash prize, the linked-winner hold; the rake on pooled pots while entries are switched on), coins for hosting after settlement, Climb week close (rank the Everyone board, pending weekly awards; cash posts only after admin approval), the nudge system (every nudge is a worker event: trigger, audience rule, quiet hours, caps, batching; push via FCM/APNs when closed, in-app banner when open, send/open/dismiss logged), voice-note clean-up, prize fulfilment nudges, nightly Paystack reconciliation | Postgres, Valkey, Paystack API, FCM/APNs, Spaces | Per-queue concurrency; add instances per queue |
| `apps/recsys` | 4002 | Read-model ranking: Home ordering, Parties tab ranking, "filling up now", pairing people into parties, nudge targeting tuned from send/open/dismiss logs, not-interested signals, archetype-first ordering | Postgres read replica or read-only role, Valkey (signals, caches, and the precomputed rankings it writes for api) | Stateless; v1 is weighted rules, every decision logged with a reason |

The app repo adds two clients to this: the Expo mobile app (players, hosts, brand teams on the move) and a web console (admin: moderation queue, verification review, templates and flagged questions; brand: party setup, prize fulfilment, team).

## Shared packages

The packages hold everything two or more services need, so no rule lives in two places.

| Package | Holds | Used by |
| --- | --- | --- |
| `packages/game` | Pure game logic, no I/O: party round state machine, question timer, correctness + speed scoring, tie-breaks, the Climb game-type registry (generator, grader, payload schema per type) and ladder engine (rounds to clear, stage points), Lagos-day and week arithmetic, the linked-winner hold rule. Tested to the millisecond. | `realtime` (live play), `worker` (settlement, week close), `api` (Climb rounds and grading) |
| `packages/db` | Drizzle schema, postgres-js client, append-only ledger helpers (post entry with idempotency key, balance views), seed | `api`, `worker`, `realtime` |
| `packages/shared` | zod schemas for every request and event, realtime event names, queue names, kobo/naira money helpers, enum constants (party status, prize fulfilment states, verification states). Published for the app repo. | All services and both clients |
| `packages/auth` | `resolveUser()`: Firebase ID token (or the dev header) → users row, a guest for a new anonymous uid; custom tokens; brand profile switching and team role checks (row 8) | `api`, `realtime` |
| `packages/email` | `EmailSender` (ZeptoMail, Brevo, Mailpit for dev), send with fallback, mail templates | `api`, later `worker` |
| `packages/queue` | BullMQ queue definitions, ioredis connections, job payload types | `api` and `realtime` (enqueue), `worker` (process) |

## Data stores and external providers

Two stores and six providers, each behind an interface so the provider can change without touching game or money rules.

| Component | Role | Notes |
| --- | --- | --- |
| PostgreSQL (DO managed) | System of record: users, brands, teams, parties, entries, results, each party's own questions, templates, ledger, messages, notifications, moderation cases | Real transactions and row locks for the ledger; party join locks the party row. Leaderboards and feeds are plain queries at launch scale |
| Valkey (DO managed) | Hot state: Colyseus room state and presence, pub/sub worker → realtime, BullMQ queues, rate limits, leaderboard sorted sets, recsys signal caches | Nothing here is the source of truth; losing it drops live rooms, not money |
| DigitalOcean Spaces | Avatars, brand logos, prize photos, voice notes | Presigned uploads from the client; voice notes capped in length |
| Firebase Auth | Session issuer only: anonymous sessions, and custom tokens the API mints after an email code or its own Google/Apple OAuth; phone SMS only to verify an optional number (never linked) | No Firebase database, no claims. Auth emulator locally; `AUTH_MODE=dev` adds the dev header and is refused in production |
| Email | Sign-in codes and transactional mail. ZeptoMail primary, Brevo backup, behind `EmailSender`; the active provider is admin-switchable and a failed send falls back to the other | Owned by the API (codes) and the worker (other mail). Keys in secrets |
| Paystack | Top-ups via hosted checkout + webhook; cash payouts via transfers | Behind a `PayoutRail` interface. Other rails: vouchers or airtime (Android), and a manual-fulfilment rail for non-cash prizes with its own status machine |
| FCM + APNs | Push delivery | Device tokens stored by `api`, sends from `worker` with retry and backoff |
| Cloudflare | DNS, TLS edge, CDN for the web console, WebSocket proxying to `realtime` | Caddy behind it on the droplet terminates and routes |

## Engineering flows

Each flow names which service acts at each step, so ownership is unambiguous when building in Claude Code.

### Party lifecycle

1. **Create** — host (user, or staff acting as a brand) walks the builder (ADR 0020): About (title, cover, up to 3 lanes picked by hand from the admin's lanes config, app_config `lanes`, or "Something else" in the host's words, seen by admins only; a public party needs one or the other), Questions (a template's prefilled list from `GET /party-templates` or one of the host's own templates from `GET /me/templates`, questions copied from the host's bank `GET /me/question-bank`, or from scratch: each question's text, four options and the right one marked; ADR 0021), Pace (seconds per question), Stakes (free, or the host's prize: cash, or a verified brand's product or experience per winning place, the split, the platform fee shown) and Doors (public or private, max players, start time). The Stakes scene reads `GET /parties/limits`: the admin's party limits from app_config "party" (seat and host prize ranges, the fee, quick picks, allowed splits; entry fees are switched off, `entriesEnabled: false`), the host's prize cap by host type, and `canOfferGoods` from `canOfferNonCashPrize()`. `api` validates the shape with `packages/shared`, refuses a question the chat word list catches (naming it by index), runs `checkStakes()` and the prize caps (422 with the first error code), writes the party with a copy of those limits and the prize rules, writes its questions and saves them to the host's bank (`syncQuestionBank()`, owner `publicHostId()`, private; kept in step on every edit before start, emptied by account deletion, a moderation removal taking its entry out), holds a host's cash prize plus the fee from their wallet (`ledger.hold`, key `party_fund:<id>`), writes goods prizes to `party_prizes` and enqueues a `party.start` delayed job.
2. **Questions** — the host wrote them; nobody else has. Before start the host's team can read, add, edit, delete and reorder them (at least 3); anyone who reads the set (the host's team always) can't join the party. Players see each question only when it opens, and the right answer only when it closes. The lobby and game header say "Host-written". (ADR 0020)
3. **Discover and share** — `recsys` ranks the party into Home and Parties for the right people (corner follows, your people, picks, "filling up"). Share links carry the referral code. Corner follows with per-corner alerts trigger a nudge in `worker`. After the party settles, `worker`'s own `record_progress` job (queued once settlement commits, retried, idempotent per party) records who played with whom and the host's corner progress (ADR 0012); a failure there never touches settlement.
4. **Join** — an invite to a free party allows guest play through a guest session; a prize party requires signup. The host's team, and anyone who has read the set, can't join. `api` seats the player in one transaction with a row lock on the party (with entries switched on, it charges bonus coins first, then cash, under an idempotency key, and insufficient funds returns 402). Lobby presence updates through `realtime`.
   **Leave** — until 2 minutes before the start, a seated player who isn't the host leaves through `api`: same row lock, the whole entry refunded leg by leg under the seat's own key (each seat is its own entry, so a rejoin is charged anew), then `player_left` on `party:events` so `realtime` closes their connections and sends the new seat count (a join sends `player_joined` the same way). The host may instead cancel the party until it goes live: `api` runs the one cancel path (`refundAndCancel`) in its own transaction, publishes `cancelled` with `by: "host"` so the room shows the host's message and closes. Every cancel path (the start job, the overdue sweep, the stall check, the watchdog, the host, an admin, a ban's effects, settlement that can place nobody) passes `refundAndCancel` a reason code, which it writes on the party with a `party_cancelled` nudge to everyone seated (and the host when it wasn't theirs) in that same transaction.

   **Moving the start** — the host's team moves it with `PATCH /parties/:id` (a new `startsAt`, or `extendMinutes` 2, 5 or 10 from where it stands, capped per party by `extendCapMinutes` and kept in `parties.extended_minutes`; ADR 0021) or starts early with `POST /parties/:id/start-now` (open, `minPlayers` seated, a playable set): `api` locks the row, writes the new start and a `party_rescheduled` nudge per seated player in one transaction, then moves the delayed `start-<party>` job, posts the chat line and publishes `edited` so `realtime` re-reads the party and sends the seats with the new start to every lobby. The worker's minute sweep records `party_fill_prompt` for a host whose party starts within `fillPromptMinutes` (outside the leave lock) with seats empty, once per start time.
5. **Lobby** — `realtime` holds the Colyseus room: presence, chat with @mentions and stickers, the "filling up" state published to Valkey so `recsys` and the Home card see it. Home shows the joined party in four states (later, soon, starting, live) and `worker` fires the T-5 and live nudges.
6. **Start or cancel** — at start time (or, if the start job was lost, at the worker's one-minute sweep of overdue open parties) `worker` cancels, refunds every seat and releases a host's held prize and fee via the ledger if fewer than two joined or the set is too short to play. Otherwise the party goes live and `realtime` starts the round at once, whether or not anyone has the room open: a realtime process opens the room for a live party that has none (`liveRooms.ts`), and the room stays open with nobody connected until the match ends, so a player who opens the app late joins mid-round and scores 0 for what they missed.
7. **Play** — `realtime` runs the round from `packages/game`: one question at a time, always for its full time (there is no lock-in: a player can change their answer until the clock ends, the last change received is graded, and its own server timestamp drives the speed bonus), graded by its format (pick one; pick all with partial credit and wrong picks subtracting; order scored per position; pairs scored per pair; picture round), speed-weighted, a reveal then a standings beat after every question. Chat is live only on the standings beat (and in the lobby and after), enforced by the room. Correct answers never leave the server before the question closes.
8. **Flag → void** — any player flags a question with one of five reasons; `realtime` tallies per room and past the threshold (share of players, with a floor) voids it for everyone, removes it from scoring with no replacement, and tells the room. A void, or an "inappropriate" flag, puts the question in the moderation queue with the host as its subject; tally and threshold are logged per party, and admins see them in Flagged questions.
9. **Finish** — `realtime` persists results to Postgres and enqueues `party.settle`; the result screen shows how many questions were voided.
10. **Settle** — `worker` computes the split in `packages/game` (the same `placeShares` math every preview uses), posts ledger entries (prize credits by place, the platform fee to the treasury, and while entries are switched on the rake taken once on pooled pots), holds a cash prize whose winner is linked to the host above the admin's threshold for one admin to clear or reject (ADR 0020 §9), creates one fulfilment case per winning place for goods, writes each player's finish to the feed and, for a bragging-rights party only, their party points for the friends and crew boards (ADR 0008), and enqueues result notifications.
11. **After** — `worker`'s `record_progress` records who played with whom, the host's corner progress and coins for hosting a party that counts; shareable result card; the host can save the party's set as their own template (`POST /me/templates/from-party/:id`, capped by `hostTemplatesMax`); no rematch (ADR 0021); guest follow-up nudge after 24h.

### The Climb

1. **Ladder** — an admin edits the ladder in the console (`api`): per stage the allowed game types, rounds (default 3), rounds to clear (default 2, the last stage 3), the default seconds per round, points (default 10/20/30/40/50), and a settings block per allowed type (ADR 0011): each type's difficulty knobs and its own time, any number either fixed for the stage or ramped from the stage's first round to its last. The editor shows the computed totals, warns when a stage needs more words of its lengths than the active word list has, refuses to save a stage the list can't supply at any length, and can sample one round of any stage, type and round with the draft settings. Each save is a new immutable config version, settings included; a run keeps the version it started with.
2. **Words** — scramble, word search and word hunt draw from one admin-managed list (`climb_words`): each word lowercase letters, 3–12 long, past the safety filter, with the games it's allowed in and an optional theme. Admins add one or paste many (a result per line), edit and switch words off; every change is in the admin log. A round stores the words it accepts, so later list edits never change a round already made. A run never stops for words: a short list widens the stage's lengths, then allows words the player hasn't met in their last few runs (each fallback logged); only a game with no usable word at all ends the run as abandoned.
3. **Run** — free and unlimited. `api` creates the run on the current version. For each round it picks one of the stage's types, reads that type's settings at the round's index, generates the round with the type's generator in `packages/game` (with the active words for its game, never one already used in the run), stores the full payload (answer included), stamps the open time and the close time from the round's computed clock, and returns only the public view. The player answers once; `api` stamps the receive time, grades with the type's grader (late = wrong), and reveals the answer. When a stage's rounds are done the ladder engine decides: cleared (points banked, next stage) or missed (run over). Clearing the last stage ends the run too. Points are the sum of the cleared stages.
4. **Scores** — when a run ends `api` folds it into the player's Lagos day (best run of the day) and week (sum of daily bests plus Today's challenge), in Postgres, then updates the Valkey sorted sets for the Everyone board. Friends boards are read from the same week's scores for the people you follow. The streak counts consecutive Lagos days with a run.
5. **Today's challenge** — written by an admin in the console (questions, options, the correct one) and scheduled for a Lagos day; off when nothing is scheduled. One attempt per player, options shuffled per player, 8 s per question, up to +100 points added to the week.
6. **Week close** — the weekly prizes (how many places win and the kobo for each) are admin config, versioned like the ladder; as each Lagos day begins `worker` pins the week to the version current then, so a week always closes with the prizes it began with. After Sunday 23:59 Lagos, `worker` ranks the closed week's Everyone board from Postgres and writes the paid places as pending awards. An admin approves them; approval posts each prize to the winner's cash through the ledger (idempotency key per award). A winner without a signed-in account stays pending until they sign in. Right after, `worker` closes each crew's week the same way on Climb plus party points and records its champion, who wears the crown for the next week (ADR 0008).

### Wallet top-up and payout

Providers are pluggable (`packages/payments`, ADR 0013); every transaction is finished by the provider that created it.

1. **Top-up** — `api` makes our reference and a pending row, then asks the provider for a checkout. The provider's webhook arrives at `POST /webhooks/:provider`; `api` authenticates it, stores it and acknowledges; `worker` runs a fresh verify with that provider and credits only if it matches our row (and the webhook) exactly, under ledger key `topup:<provider>:<ref>`. A missed webhook is credited by the worker's own scheduled verify (the same server-to-server check and matching; the app's polling never credits); a webhook the verify doesn't agree with yet is retried; a declined card leaves it pending until the cutoff; a mismatch waits for an admin.
2. **Payout request** — `api` checks `canWithdraw` (18+ included: `age_confirmation_required` / `age_restricted`, ADR 0018 §9; a verified phone only while the admin's `phone` switch is on, off at launch: `phone_unverified`), limits and the pause, and debits cash into `payout_pending` in the same transaction that creates the payout (no provider call yet). Over a threshold it waits for an admin.
3. **Send** — `worker` marks it submitted, then sends with our reference as the provider's idempotency key. Definite success settles (and records the fee), definite failure reverses, anything else is unknown and requeried with backoff (never resent without asking first, never reversed on a timeout; a resend waits out a long quiet period and any refusal of it is unknown too).
4. **Reconcile** — nightly `worker` job compares each provider's lists with our top-ups and payouts and records every difference for an admin (never fixed automatically); an hourly job checks the ledger's invariants in one snapshot and pauses payouts on a breach that repeats in a second one. A reversed payout the provider says was paid freezes that person's withdrawals until two admins resolve it.

### Questions (ADR 0020)

There is no question engine and no AI. Every question is written by the party's host: from scratch, or starting from a template (a fixed, prefilled list for an occasion, versioned admin config like About you; a party keeps a copy of its name and occasion). The question and option text goes through the chat profanity word list before publishing. Questions live with their party (no shared bank). Pick one is the only format hosts write at launch; the other graders stay in `packages/game`.

### Onboarding and sign-in (ADR 0006; onboarding v2, roadmap 5c)

1. The app signs in to Firebase anonymously on the first screen; the first `api` call creates a guest row. About you comes from admin config (`GET /onboarding/about`, person or brand set, versioned); answers go through `api` (`PATCH /me/onboarding { about: { version, answers } }`), checked against that version and stored with it, and `api` derives lanes and the archetype (highest summed option weight; brands are host) with `deriveAbout()` from `@contestly/shared`; a set's lanes question lists the offered lanes, pre-ticked from earlier picks, and once answered its picks are the lanes. A new version, saved in the console (`PUT /admin/onboarding/about/:audience`, logged; `POST …/preview` maps picks before saving), never touches existing answers; Me edits against the current version with a prefill (`GET /me/onboarding`). ADR 0009. They are the first signals `recsys` uses; the archetype is what Home opens with. Brand onboarding itself is row 8.
2. No onboarding round (removed in 5c): no `OnboardingRoom`, no onboarding questions, no onboarding coins.
2b. A bit about you (ADR 0018 §9): after About you, still a guest session, the app reads `GET /me/demographics` (its `ask`: onboarding, second, or null, from the `demographics` app_config and the ask count) and saves or skips through `PATCH /me/demographics { gender?, dateOfBirth?, state?, ask? }`; an ask counts towards two at most. The second ask comes after the first finished party, for those who skipped. The answers are private (only these routes and the admin's logged view read them; `GET /admin/insights/demographics` gives counts). Deleting an account clears them.
3. Save your profile: an email code (`api` sends it through `EmailSender`: the admin's primary provider, then the other) or Google/Apple over the system browser, returning by deep link with a one-time code. Both end in `api` deciding the account (the guest's own row signs up, or an existing account is signed into) and minting a Firebase custom token. Signing up pays held Climb awards (and a sign-up bonus, if open question 5 decides on one, once per normalised email and device).
4. Your people: while the admin's `phone` switch is on (off at launch, 18 Dec 2026; `GET /config`'s `phone.enabled`), the phone number is verified by Firebase SMS (not linked) and contacts are matched by HMAC of hashed numbers; off, the app doesn't ask and `api` refuses both with 404 `phone_disabled`. Name and face, then Home, or the lobby of the staked invite the person opened.
5. Deleting an account (ADR 0010): the app re-verifies with the same sign-in flows (any sign-in to the session's own account opens a 5-minute window), checks `GET /me/deletion`, then `DELETE /me`. `api` archives the row in one transaction (identities disabled, bonus forfeited through the ledger, crews handed over, follows and crew invites moved to their archive tables, unpaid Climb prizes voided and logged, a run in progress abandoned), then drops the user from the Everyone board and open rooms (`user_deleted` on the admin events channel) and disables the Firebase user. `worker` clears archives past the retention period once one is set.

### Nudges and notifications

Every nudge is an event `worker` emits, delivered as push when the app is closed and as an in-app banner when it is open, with identical content and deep link. Each has a trigger, an audience rule, a quiet-hours rule and a cap.

1. A domain event lands in the worker (party T-5, round started, one of your people joined, @mention, head-to-head flip, streak at risk, weekly seats released, prize confirmed, guest game ended, no session for 3 or 7 days, verification result, party crossing 60% full close to start).
2. `worker` resolves the audience, applies per-category toggles from `api`, the global cap of 3 pushes a day outside live-party events, quiet hours 23:00–07:00 local (except T-5 and live for parties the user joined), and batching ("Ada and 2 others").
3. It writes the in-app notification row, publishes to Valkey so `realtime` shows the banner if the user is online, and otherwise sends through FCM/APNs with retry.
4. Send, open and dismiss are logged per nudge; `recsys` reads those logs to tune who gets what. No push ever leads with money.

## Cross-cutting rules

These hold in every service and belong in `CLAUDE.md` so the coding agent never relaxes them.

- **No AI anywhere** (ADR 0020): no model in any flow; a feature that needs one gets an ADR first.
- **Money is integer kobo**, cash and bonus coins are separate accounts, and the ledger is append-only with an idempotency key on every entry. Balances are materialised in `ledger_accounts` and change only inside `ledger.post()` in the same transaction as the entry.
- **Server authority**: timing, scoring, graders, tie-breaks and payouts run in `packages/game` on the server. Clients render; they never decide. Services never call each other over HTTP: `api` enqueues jobs, `worker` consumes them, `realtime` and `recsys` share state through Valkey.
- **Rate limits**: per user for signed-in requests (Nigerian carriers use CGNAT, so one IP is many people), per real client IP otherwise, read from CF-Connecting-IP only when the request came through Caddy from Cloudflare. Sign-in codes have their own per-IP and per-email limits. Limits live in Valkey, so every API instance shares them.
- **No party stays live without a room moving it**: the room records each question opening; the worker's minute sweep re-kicks a live party with no progress for a question cycle plus a grace, then cancels and refunds it.
- **Idempotency everywhere money moves**: join, leave, webhook, settle, payout. Replaying any of them is a no-op.
- **Fail closed**: a question the word list catches can't be published, a party whose set is too short never starts, payouts that breach caps or budget do not post.
- **Never leak**: correct answers stay server-side until the question closes; a party's set is visible only to its host's team before start, and anyone who has seen it is barred from playing that party.
- **Always disclose** that the questions are host-written.
- **Never present fake presence**: counts, "filling up" and leaderboards come from real room state.
- **Money is never the headline**: Home, onboarding and every push lead with play and people, not pots.
- **Cash is 18+** (ADR 0018 §9): `ageStatus()` in `@contestly/shared/demographics` is the one rule; `cashAgeCheck()` in `packages/db/src/payable.ts` is the one gate, called by joining a prize party, creating one (the acting person), paying a Climb cash prize (held until confirmed; a minor's place passed over at week close) and withdrawals (`withdrawBlockReason`). Passing it locks the date of birth; only an admin changes it then, logged with a reason.
- **Non-cash prizes are a fulfilment state machine** (awarded → arranged → delivered, or disputed), one per winning place, not a cash entry with a note. **Only verified brands offer them** (`canOfferNonCashPrize()`); everyone else's prizes are cash.
- **Stakes stay inside the party limits** (`checkStakes()` on the server, the app's check only explains), and **a split needs one more seat than it has winners**. A host's cash prize is **held at creation**, paid by place at settlement, released on cancel.
- **Recsys reads, never writes** game or money state, always returns something, and every suggestion carries a reason the UI can show. Not-interested sticks.
- **Nudges are worker-owned events** with push and in-app parity, opt-in at the first concrete moment (never on launch), per-category toggles, caps and quiet hours.
- **Trust and safety**: block, mute, report; profanity filter at the composer and on host-written questions; voice notes moderated when someone reports one; ban freezes the wallet. Brands can message players who joined their parties, never cold.
- **Observability**: every service emits structured logs with request and party IDs; settlement and payout jobs are traced end to end; recsys logs each decision and reason.

## Deployment on DigitalOcean

One droplet runs the four service containers behind Caddy; Postgres and Valkey are DO managed; the web console is static on a CDN; Cloudflare fronts everything. CI builds one image per service from the single Dockerfile and deploys to a staging compose stack before production. The mobile app ships through Expo with OTA updates for copy and balance changes.

Build order, matching the roadmap already in `CLAUDE.md`:

1. Repo split (`contestly-services`, `contestly-app`) and the published `packages/shared`.
2. Game engine in `packages/game` (round state machine, the five format graders) and Colyseus rooms in `realtime`; decide the host entity.
3. Host-written questions and templates (ADR 0020; it replaced the AI question engine built here first); flag → void in the room.
4. The Climb: game types and ladder, server-graded runs, daily/weekly scores, Today's challenge, boards, weekly awards.
5. Accounts: brands, teams, profile switching, verification; guest sessions for free-party invites.
6. `recsys` v1: rules and weighted scores with logged reasons.
7. Chat: party chat and DMs on one composer, voice notes to Spaces, moderated when reported.
8. Feed, friends leaderboard, profile stats from real results.
9. Nudges: device tokens, FCM/APNs and in-app banners in `worker`; the full trigger catalogue with caps, quiet hours, toggles and send/open/dismiss logging.
10. Paystack: top-ups, pluggable payout rail, nightly reconciliation.
11. Trust and safety: block/mute/report, moderation queue, ban and wallet freeze.
12. Firebase Auth end to end, onboarding (About you from admin config).
13. Caddy, CI, staging, production.

## Open decisions

- [ ] **Host entity** — one `host` owner that is a user or a brand (Akinola's view), or the brand as public host with the creating staff user recorded underneath. Decide at party-creation time and write a short ADR.
- [ ] **Concurrency targets** — how many concurrent parties and players per `realtime` instance to load-test against before launch.
- [x] **LLM and transcription providers** — closed (ADR 0020): no AI anywhere; every question is host-written and voice notes aren't transcribed.
- [ ] **Read replica for recsys** — read-only role on the primary at launch, or a replica once Home queries show up in Postgres load.
- [x] **Climb content** — decided: puzzle game types (pattern, scramble, word hunt, quick maths, memory, pattern recall, word search) as a registry in `packages/game`, generated in code from per-stage settings (ADR 0011) and the admin word list; no trivia in runs (Today's challenge is the quiz).
