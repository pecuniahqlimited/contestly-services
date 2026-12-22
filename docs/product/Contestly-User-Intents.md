# Contestly User Intents

11 Oct 2026 · Solomon · updated 31 Oct 2026 for corners (row 6c, ADR 0012), 3 Nov 2026 for light and dark (row 6d) and 30 Nov 2026 for host-written questions with no AI (row 2b, ADR 0020)

Doc: https://claude.ai/code/artifact/df051d87-b630-40cc-b686-4498130527a8

## How to read this

This is the complete list of what a person can set out to do in Contestly, as designed in the prototype and CLAUDE.md as of 11 Oct 2026. Each intent is written as "As a [actor], I want to [do X] so that [outcome]", with the acceptance rules the architecture must support and the system capabilities it touches. It is the input for the platform and solution architecture; it does not prescribe tables, services or APIs.

**Actors**

| Actor | Who | Can |
| --- | --- | --- |
| Visitor | Opened the app or an invite link, no account | Browse the welcome, join a free party as a guest |
| Guest | Visitor playing a free party under a display name | Play and chat in that one party; no score kept, no prizes, no coins |
| Player | Signed-up person on their personal profile | Everything below except brand-only actions |
| Host | A player who created a party | Write the questions, configure, invite, advance rounds; never plays their own party (ADR 0020) |
| Corner host | A player who has unlocked a corner, or a verified brand | Everything a host can, plus posts to followers, a Regulars board and party alerts to followers. One corner per account |
| Brand | A verified business profile run by one or more players | Host parties with cash, product or experience prizes; message players who joined its parties; never joins as a player |
| Brand team member | A player attached to a brand with a role | Host on the brand's behalf; the brand is shown as host, the person is recorded |
| Admin | Internal, with a role: admin or super admin (19 Dec 2026) | Verification review, flags, configuration; a super admin also gives and takes roles, runs the Contestly team and sets Contestly's prize limits; out of scope here |
| Contestly team member | An admin added to the platform brand's team by a super admin | Hosts as Contestly, exactly as any brand team does; Contestly's cash prizes are platform money within its monthly budget and per-party limit |

**Scope.** Two game modes (Party, The Climb), the social layer, accounts and money. Admin tooling, analytics and marketing surfaces are not covered. Every intent below has a corresponding screen or state in the prototype (`Prototype.jsx`, UI flow tab).

## 1. Entry and onboarding

Onboarding is a 90-second game that ends on Home. Three entry states decide what the visitor sees first.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 1.1 | As a visitor, I want to understand what Contestly is in one screen so I can decide to jump in | Welcome shows the brand, one line, three mode rows, Jump in. Never leads with money paid out, pots or "win cash" | App shell |
| 1.2 | As a visitor with an invite to a free party, I want to join as a guest with just a name so I can play without signing up | Allowed only when the party is free (no prize of any kind). Guest plays and chats; score not saved; not eligible for prizes; persistent sign-up nudge in lobby and on result | Invite links, party rules, guest session |
| 1.3 | As a visitor with an invite to a prize party, I want to sign up and land in that party so I can play for the prize | Required when there's a prize (cash or goods). Welcome says why in one line. Sign-up ends in that lobby | Invite links, onboarding, wallet |
| 1.4 | As a visitor, I want to say whether I'm a person or a brand so the rest of onboarding fits me | Two tiles. Brand path gets brand picks and the verification checklist afterwards | Accounts |
| 1.5 | As a new player, I want a few quick questions about me, at my own pace, so the app knows my interests and what I'm here for without a form | Questions and options are set in the admin console (versioned) and map to lanes and the archetype (competitor / host / grinder / fan). A "Pick your lanes" question lists the offered lanes, with the ones my earlier picks suggest already ticked; what I pick there are my lanes (ADR 0009). Not timed; back allowed. No pick is asked twice. Editable later from Me | Profile, admin config, recommendation |
| 1.5b | As a new player, I can tell Contestly a bit about me, or skip it (ADR 0018 §9) | One optional screen after About you, "A bit about you": gender chips (male, female, prefer not to say), date of birth, state (36 states, FCT, Outside Nigeria). Skip moves on. One line: "Only used to improve Contestly. Never shown to anyone." Skipped: asked once more as a sheet after the first finished party (twice at most, admin config). Never on a profile or shown to anyone; counted only in aggregate; cleared on deletion. Editable in Me | Profile, admin config |
| 1.6 | (Removed Oct 2026: the coins bridge screen) | | |
| 1.7 | (Removed Oct 2026: the quick-fire coins round) | | |
| 1.8 | As a new player, I want to save my profile in 10 seconds without leaving the app | Google, Apple (iOS) or email + a 6-digit code typed in the app; no links, no passwords. Any sign-up bonus is credited idempotently, once per normalised email and device | Auth, ledger |
| 1.9 | As a new player, I want to see which contacts are already here, and start with corners in my lanes followed | Contacts only on request; matched by phone hash against people who added a number. Matched contacts become my people (no follow; challenge them or add them to a crew from here). Optional "add your number so friends can find you" on the same screen (only while the admin's phone switch is on; off at launch, 18 Dec 2026, and then contacts aren't offered either). Honest empty state when nobody matches. Lane corners (people's and brands') are pre-followed, reversible on the same screen | Contacts, corner follows |
| 1.10 | As a new player, I want to set a name and @handle and go straight to Home | Handle is unique and is the @mention token. No "first move" screen; Home already recommends | Profile |
| 1.11 | As a new brand, I want to finish verification after naming my brand so I can host with real prizes | Checklist: registration number, logo, site or social, business email; payout account only for cash prizes. Can host with coins before verified; cash and product prizes unlock on approval | Brand verification, review queue |
| 1.12 | As a returning person, I want "I have an account" to take me straight to sign-in | The same Google / Apple / email-code screen | Auth |
| 1.13 | As a player with winnings, I want to withdraw them safely | A date of birth showing 18+. A verified phone number, one per account, is required before the first cash withdrawal only while the admin's phone switch is on (off at launch, 18 Dec 2026) | Auth, wallet |
| 1.14 | As a player trying a cash action (a prize party, hosting one, a Climb cash prize, a withdrawal), I want to be asked my date of birth there and then, and carry on | Cash is 18+ (ADR 0018 §9), self-declared. No date of birth: a sheet asks for it ("Prize parties and withdrawals are for 18+"), then retries the action. Under 18: "You need to be 18 or older for prizes and withdrawals. Free parties and the Climb are open to you."; lists show prize parties as unavailable with that line instead of a Join that fails. A date of birth that has passed a cash check is read-only in Me ("Contact support to change it") | Accounts, wallet, parties |

## 2. Home and discovery

Home is one card and one bar: the mode I'm in, what's happening, what to tap. It never scrolls into a feed and is never blank.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 2.1 | As a player, I want Home to open on the mode that fits me so I don't have to look for it | Archetype only decides what's first (grinders open on The Climb; brands see Host only). Everyone can switch Party / Climb with one toggle | Recommendation |
| 2.2 | As a player, I want the Party card to tell me what to do now, in my situation | Copy per archetype (competitor: "Settle it" / Challenge a rival; host: "Get your people together" / Start a party; fan: lane brand hosting tonight). No single party is promoted on the card unless I'm in it | Recommendation |
| 2.3 | As a player with nothing open, I still want a move | Pill reads "No parties open"; actions become Start a party and Invite friends; Today's challenge and The Climb remain | Recommendation, fallback |
| 2.4 | As a player who joined or is hosting a party, I want Home to become that party | Four states by time to start: later (friends' faces, Remind me, Invite, Open the lobby), soon (<15 min), starting (≤2 min, green, live countdown, Enter the room), live (Join the round straight into the question). "+N more parties you're in" opens Chats › Parties | Party state, scheduling |
| 2.5 | As a player, I want to see when a party near me is filling up so I can get in before it starts | "Filling up" nudge on Home and badge in Parties when ≥60% full and <10 min to start | Recommendation, live counts |
| 2.6 | As a player, I want today's free challenge one tap away and to know if I've done it | Green quest bar when not done (who leads my friends); dark with tick and reset countdown when done | Daily challenge |
| 2.7 | As a player, I want three lines of what my friends did recently | Tappable; "All" opens Chats › Activity. Never leads with winnings; says "cleared stage 3", "beat Chidi", "scored 4/5" | Activity |
| 2.8 | As a player, I want to browse open parties ranked for me and filter them | Parties tab: For you, Corners I follow, Brands, Free entry, Starting soon; public parties from hosts without a corner are included, ranked by the recommendation service; search across parties, corners, people | Recommendation, search |
| 2.9 | As a player, I want to say "not interested" on any party and have fewer like it | × on the card; the signal sticks per user and lowers that category/host | Recommendation |
| 2.10 | As a player, I want to see corners worth following under the parties list | Suggested from lanes, corners my people follow, and lane brands; official corners (Contestly's and partners', ticked by an admin) always first | Recommendation |
| 2.12 | As a player, I want to find a corner by name, by its host's handle or by lane | Corner search: shown corners only; official first, then my lanes, then most followed; 20 a page (19 Dec 2026, ADR 0012) | Corners |
| 2.11 | As a player, I want my streak, level and wallet visible at the top of Home without clutter | Level ring (XP), streak chip (opens leaderboard), bell (opens Chats › Activity), wallet pill (coins and cash) | Profile, ledger |

## 3. Party creation

Creation is a five-scene builder, not a form (ADR 0020): About → Questions → Pace → Stakes → Doors. The host writes every question; there is no AI.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 3.1 | As a host, I want to name my party, pick a cover and its lanes | Name, cover, up to 3 lanes picked by hand from the admin's offered lanes, or "Something else" in my own words (up to 40 characters, name-filtered, seen only by admins, who use it to decide new lanes). A public party needs one or the other; a private party may have neither (for discovery; 19 Dec 2026) | Party service, admin config |
| 3.2 | As a host, I want a head start for an occasion | Questions opens on Templates: occasion cards (birthday, bridal shower, couples' hangout, game night, office party, reunion) with a pitch and question count; picking one prefills its questions (and suggested options where the admin wrote them), its pace and cover. "From scratch" starts an empty set. Both land in the same editor | Templates (admin config) |
| 3.3 | As a host, I want to write my own questions | Question cards with four options; tap one to mark it correct; add, delete, reorder. At least 3, each with one right answer, to publish. A word the chat filter catches blocks publishing and names the question | Party questions |
| 3.4 | As a host, I want to set the pace | Seconds per question | Party service |
| 3.5 | As a host, I want to set the stakes: free, or I put up the prize | Free (bragging rights, open to guests) or the host's prize: a cash amount from my cash balance, plus the platform fee shown before publishing, or for a verified brand a product or experience per winning place. Split winner-takes-all / 70-30 / 60-30-10, one more seat than winners. No entry fees (switched off) | Ledger, prize fulfilment |
| 3.6 | As a brand, I want to give away a product or an experience rather than cash | Needs a verified brand to publish; winner and brand are messaged to arrange delivery within 7 days; status tracked | Brand verification, fulfilment state machine |
| 3.7 | As a host, I want to decide who can join | Public (listed; my corner's followers pinged if I have a corner) or private (link only) | Visibility |
| 3.8 | As a host, I want to understand that I don't play | Plain line: "You wrote the answers, so you're hosting this one." The host, their team and anyone who has seen the set can't join it | Party rules |
| 3.9 | As a host, I want to open the party and have my corner's followers told | Publish creates the party with its questions, enqueues corner follower alerts (when the host has a corner) and lands me in the lobby with the invite sheet open | Party service, notifications |
| 3.10 | As a host, I want to fix a question before the start | Edit, add, delete or reorder the party's questions while it's open (never below 3) | Party questions |
| 3.12 | As a host, I want to reuse questions I've written | Every question I publish is saved to My questions automatically, with the parties it was in. In the editor, "From my questions" opens it (search, newest used first, each "used N× · last 12 Dec"); picking copies questions into this party to edit there; the bank is unchanged. I can delete one. Private to me; a brand's is shared by its team per role. Removed by moderation, it leaves; deleting my account empties it (ADR 0021) | Question bank |
| 3.13 | As a host, I want my own templates | Save a set as my template from the builder (or update the one I started from) or from a party I hosted: a name, an occasion from Contestly's list, cover, pace, questions with answers. The Templates tab shows Contestly's templates and My templates; rename, delete; up to a cap (config, 20; "Delete one to save this") (ADR 0021) | My templates |
| 3.11 | As a host, I want something back for hosting | Bonus coins for hosting a party that counts (real players), up to a daily cap; never withdrawable | Coins, ledger |

## 4. Party lobby and gameplay

Every round is three beats on a server clock: question, reveal, standings. Chat is open only on standings and in the lobby.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 4.1 | As a player, I want to see what a party is before I join: host, pot or prize, seats, start time, which of my people are in, and that the questions are host-written | Lobby header, stats row, members row, pill "Host-written" | Party read model |
| 4.2 | As a player, I want to join with a clear confirmation | Confirm sheet shows the prizes and the start. Join locks the party row; full party cannot be oversubscribed; replay is a no-op. No entry fees (switched off, ADR 0020) | Ledger, concurrency |
| 4.3 | As a guest, I want to be in the lobby and play without an account | Banner states guest limits; Sign up link; result screen repeats the offer | Guest session |
| 4.4 | As a player in a lobby, I want to chat with @mentions, emoji and voice notes, and invite people | Composer shared with DMs; voice notes capped and stored; invite sheet with share targets, my people and my crews | Chat, media storage, share links |
| 4.5 | As a player, I want to follow the host's corner from the lobby | "Follow corner" beside the host name, shown only when the host has a corner | Corner follows |
| 4.6 | As a player, I want each question delivered to everyone at once with a visible clock | Server opens and closes rounds; client shows server-synced timer; A–D coloured tiles for pick-one and picture; dedicated UIs for pick-many, order, match | Game engine, realtime |
| 4.7 | As a player, I want to change my answer until time runs out | Selection changeable until the clock ends; no Lock in; whatever is selected at the end is the answer (or no answer); the speed bonus uses the time of the final change; the question always runs its full length | Game engine |
| 4.8 | As a player, I want to be scored on correctness and speed, with partial credit where it applies | Base + speed bonus from server open time; pick-many: right minus wrong over total; order and match: per position/pair | Game engine |
| 4.9 | As a player, I want to see the answer, my pick, my points and how the room answered right after each question | Reveal: verdict card (Correct +N / Partly / Not this one / No answer / Voided), correct option highlighted, "Your pick" marker, per-option distribution bars and %, "N didn't answer". Distribution and correct index are null until the round closes | Game engine, reveal payload |
| 4.10 | As a player, I want to know why the answer is right without it taking up the screen | Explanation behind an ⓘ, opens a sheet; shown only if the host wrote one | Party questions |
| 4.11 | As a player, I want to see standings after every question, animated so I can feel myself move | Top-5 ladder animates from `prev_rank` sent by the server; ▲/▼ deltas; my row pinned below with gap to 5th if outside; reduced motion cross-fades | Game engine, realtime |
| 4.12 | As a player, I want to chat on the standings screen only, live-stream style | Pinned composer, last three messages floating; chat closed during question and reveal; thread persists in the room | Chat gating |
| 4.13 | As a host, I want to move the room on when everyone has seen the reveal or standings | "Show standings" after a 3s floor; "Next question" on standings; all later rounds shift by the saved time in one transaction | Scheduling |
| 4.14 | As a player, I want to flag a bad question and have it fixed for everyone | Reasons: wrong answer, more than one right, unclear, out of date, inappropriate. Past a threshold (share of players, with a floor) it's voided for the room and removed from scoring, with no replacement, and the room is told. Inappropriate flags and voids go to the moderation queue | Realtime, moderation |
| 4.15 | As a player, I want a result screen that settles the money or the prize and lets me act | Final board; cash prizes credited to cash balance; non-cash prize starts fulfilment with both sides messaged; voided count shown; Share, follow the host's corner (no rematch, ADR 0021: hosting a new party is the rematch, and everyone I finished with is in its invite sheet); everyone I finished with becomes one of my people | Ledger, fulfilment, share |
| 4.17 | As a player who dropped off, I want to rejoin the round in progress | Reconnect token re-enters the room at the current beat | Realtime |
| 4.18 | As a player, I want a party that doesn't fill to refund me | Under 2 players at start: cancelled, the host's prize and fee released (and any entries refunded) with idempotent ledger entries | Worker, ledger |
| 4.19 | As a player or host, I want to know why a party was cancelled | Every cancel keeps a reason (too few players, with how many joined and were needed; the host; Contestly; questions not ready; something technical) and everyone seated, and the host unless they did it, gets a `party_cancelled` nudge. The cancelled screen words it by reason and by viewer with real numbers and names. Players: Find another party, Back to home, never a refund line. The host: their prize and fee are back (when there was a cash prize), Reschedule (a new party made from this one, same questions), Back to home | Party lifecycle, nudges |
| 4.20 | As a host, I want to start as soon as enough people are in | "Start now" in the lobby for the host's team, on once `minPlayers` are seated ("Needs 2 players to start · 1 in" until then) and the set is playable. The start moves to a short countdown (`startNowCountdownSeconds`, 60), the start job with it; players get "starting in 1 min" and the lobby counts down | API, worker, realtime |
| 4.21 | As a host whose party isn't full near the start, I want options | At T−`fillPromptMinutes` (5) with seats empty: a nudge and a lobby card "3 of 5 players have joined" with Start with 3 (when the minimum is in), Extend 10 min, Change seats, Cancel party. Inside the 2-minute lock only start and cancel ("Too late to change: it starts in under 2 min"). Doing nothing starts or cancels at the start time as before | Worker nudges, lobby |
| 4.22 | As a player, I want to hear when the start time moves | The host moves the start (Seats & start, Extend): everyone seated gets `party_rescheduled` with the new time in their own zone, plus the chat line. Quiet hours apply, except within the hour before the new start | API, nudges |
| 4.24 | As a host, I want a few more minutes without fiddling with the time | +2 min and +5 min on my party page and in the lobby while it's open and outside the 2-minute lock; the fill card's Extend 10 min the same. Players get `party_rescheduled` and the chat says "The host added 5 min." At most `extendCapMinutes` (15) in all per party ("That's as late as this party can go."), and none after Start now (ADR 0021) | API, nudges |
| 4.25 | As a host of a private party, I want to fill seats from the lobby | A pinned card at the top of the party page's and lobby's chat: "Private party · Share the invite to fill seats" with Share and Copy link ("Link copied"). Gone once the seats are full or the party has started. The header's share icon stays on every party. No party code (ADR 0021) | App |
| 4.23 | As anyone with a share link, I want it to open the party | `${PUBLIC_WEB_URL}/p/<id>` and `contestly://party/<id>` open the party page (the /p route replaces itself). Signed out: the invite flow (guest join for a free party, sign-up for a prize party, ending in it). A private party opens from its link. One that's over or cancelled says so plainly | App routing |

## 5. The Climb

A free solo ladder of N stages (config in the database, edited by an admin). Every run starts at stage 1; a run ends when you miss a stage or clear the last one.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 5.1 | As a player, I want to see the ladder and my week before I play | Climb home: today's best, all-time best run, the stage ladder with each stage's game type, Today's challenge, this week's days played / stages / points / friends rank, my Everyone rank and the gap to the prize line, my week by day, my records | Config, scores |
| 5.2 | As a player, I want to climb as often as I like, free | No entry, no seats, no walk-away. Only my best run each day counts | Game engine |
| 5.3 | As a player, I want short puzzle rounds of different kinds | Pattern, scramble, word hunt, quick maths, memory; each stage allows one or more types and a round picks one; generated and graded on the server, answers kept until the round closes | Game engine |
| 5.4 | As a player, I want to clear a stage by getting enough rounds right | Rounds per stage (default 3), rounds to clear (default 2, the last stage 3), seconds per round, all config. Missing the mark ends the run; stages already cleared keep their points | Game engine, config |
| 5.5 | As a player, I want points that add up across the week | Run = sum of cleared stages' points (default 10/20/30/40/50). Day = best run that Lagos day. Week = sum of daily bests plus Today's challenge, Monday–Sunday | Scores, leaderboard |
| 5.6 | As a player, I want a daily quiz that's the same for everyone | Today's challenge: written by an admin, off unless scheduled for the day; one go; options shuffled per player; 8 s a question; up to +100 points | Today's challenge |
| 5.7 | As a top player, I want the week's prize when I place | At week close the top X on Everyone (admin config, default 10) become pending awards; an admin approves; cash goes to my cash balance through the ledger. Only signed-in accounts are paid; otherwise the award waits | Worker, ledger, admin |
| 5.8 | As a player, I want to share a good run | Share card leads with the climb (stages, points), never an amount | Share |

## 6. Daily loop and progression

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 6.1 | As a player, I want a free daily challenge, the same for everyone, so I can compare with friends | Today's challenge (5.6): admin-written, 8 s a question, resets at Lagos midnight, up to +100 Climb points; no coins | Today's challenge, leaderboard |
| 6.2 | As a player, I want to dare friends with my score | Share card hides the score until the friend plays | Share |
| 6.3 | As a player, I want to keep a streak and know when it's at risk | Streak = consecutive Lagos days with a Climb run; at-risk nudge 3h before midnight | Streaks, nudges |
| 6.4 | As a player, I want a friends-first weekly leaderboard with the gap to the next rank | Your people (crew mates, contacts, people I've finished a party with recently, people I message each other with) by default, Everyone behind a tab (crews in row 6); Monday–Sunday, Lagos time; points from Climb daily bests plus Today's challenge; weekly prizes from Everyone only; my row pinned; challenge from any row | Leaderboard |
| 6.5 | As a player, I want to level up from play | XP from daily, parties, stages; level ring on Home | Profile |
| 6.6 | As a player, I want missions that pay coins | Daily and weekly; progress visible; claim on completion | Missions, ledger |
| 6.7 | As a player, I want badges for milestones | Earned on events; shown on profile | Profile |

## 7. Social

Chats is a top-level tab (Home · Parties · + · Chats · Me) holding Messages, Crews, Parties and Activity.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 7.1 | As a player, I want to follow corners (hosts' and verified brands'), and unfollow | People never follow people. Follow is public; the count shows on the corner | Corner follows |
| 7.2 | As a player, I want per-corner party alerts I can turn on or off | Bell on a followed corner; on by default on follow | Corner follows, nudges |
| 7.3 | As a player, I want to open anyone's profile from anywhere their name or face appears | Feed, chat, @mentions, lobby, results, leaderboard, activity, lists | Profiles |
| 7.4 | As a player, I want to see my head-to-head record with someone and challenge them in one tap | H2H from shared party results; Challenge pre-fills creation | Stats, party creation |
| 7.5 | As a player, I want to see a person's stats, head-to-head, crews and corner, and which of my people follow a corner | Profile has no follow button; it links to the person's corner if they have one. A corner shows "N of your people follow this" | Profiles, corners |
| 7.6 | As a player, I want to message a person with text, emoji and voice notes | One-to-one threads; same composer as party chat; Challenge from the thread header (today's challengeable runs, `GET /me/climb/runs/challengeable`; none today: play a run first). Once a request is accepted, or both have written, we're each other's people ("You message each other") | DMs, media storage |
| 7.7 | As a player, I want party chat to work before, during (standings only) and after the party | Thread lives in the room; reachable from Chats › Parties | Chat gating |
| 7.8 | As a player, I want to @mention someone and have them notified | Autocomplete from room members; mention nudge batched per thread | Chat, nudges |
| 7.9 | As a brand, I want to message players who joined my parties, and not cold-message anyone | Enforced server-side | DMs, brand rules |
| 7.10 | As a player, I want to share a party invite, a result or a profile to WhatsApp, Status, Instagram or by link | Deep links carry the inviter; a shared party opens the invite entry state | Share links |
| 7.11 | As a player, I want a referral code that rewards me and my friend | 200 coins each once the friend plays | Referrals, ledger |
| 7.12 | As a player, I want to see the corners I follow and my people | Following list and Your people on Me (`GET /me/people`, each with why: crew, contacts, you message each other, played with you); a corner's follower list is open question below | Corner follows, played-with, DMs |
| 7.13 | As a player, I want to block, mute or report a person or a party | Reports go to a moderation queue; blocked users can't message or join my private parties | Trust and safety |
| 7.14 | As a player, I want people I play with to become my people without asking | Finishing a party together, a matched contact, or a shared crew makes someone one of my people; played-with expires after a recent window (config). Drives the friends board, DMs (direct, else a request), lobby faces and nudges | Played-with read model, DMs |
| 7.15 | As a crew's creator or admin, I want to invite anyone I can find by handle | My people first, then search. Each result says Invite, Member, Invited, or why not: they take invites only from people they've played with, they said no to this crew in the last 30 days. At most 20 people I'm not connected to a day. Someone I haven't played with is told so on the invite. Never guests or brands, nor across a block | Crews, people search, nudges |
| 7.16 | As a player, I want to choose who can invite me to crews | Me › Privacy: Anyone (default) or Only my people | Privacy setting |
| 7.17 | As a crew member, I want alerts for a crew's messages when I choose | Per crew, off by default, in the crew's settings; @mentions always come through | Crews, nudges |

## 7b. Corners

A corner is a host's home: one per account, earned by bringing people together. Verified brands get one on approval. Anyone can host without one. Roadmap row 6c, ADR 0012.

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 7b.1 | As a host, I want to see how close I am to unlocking my corner | Locked corner tile in Me with a ring per threshold: finished parties hosted, real players per party, distinct players, new players brought. Thresholds are versioned admin config. A real player is signed in, actually played, and isn't the host. A new player's first finished party on Contestly was mine, or they signed up from my invite. The ring moves on my result screen | Corner progress, config |
| 7b.2 | As a host, I want unlocking my corner to feel like an achievement | Full-screen reveal when the last threshold is met; name the corner, pick a lane and accent; everyone from the qualifying parties is offered Follow in one tap | Corners, nudges |
| 7b.3 | As a player, I want a corner to show me why to follow it | Header (name, lane, accent, followers, live ring while a party runs), Up next with Remind me, Winners (recent podiums), Regulars, host posts | Corners, parties, boards |
| 7b.4 | As a corner host, I want to post to my followers | Short text post with an optional image; appears in followers' feeds; no money-led copy | Corner posts, feed |
| 7b.5 | As a follower, I want to react to and reply to a host's post | Reactions and one level of replies; replies use the chat pipeline (profanity mask, rate limit, report) | Corner posts, moderation |
| 7b.6 | As a corner host, I want to keep my corner clean | Delete any reply; mute a follower in my corner; report | Moderation |
| 7b.7 | As a regular, I want to see where I rank among a corner's players this week | Regulars board from this corner's parties, weekly, crown for the top regular, built like crew boards | Boards |
| 7b.8 | As a corner host, I want my corner to grow with me | Levels after unlock by players hosted; thresholds and perks in admin config. A corner is never removed for inactivity; a ban removes it | Corners, config |
| 7b.9 | As a verified brand, I want a corner without unlocking one | Created on approval with the brand's name and logo | Brand verification, corners |

## 8. Accounts, brands and money

| # | Intent | Acceptance rules | Touches |
| --- | --- | --- | --- |
| 8.1 | As a person, I want one login with a personal profile and any brand profiles I run, and to switch between them | Switcher on Me; acting profile shown; brands host only | Accounts, sessions |
| 8.2 | As a person, I want to create a brand later from my personal profile | Goes through the brand onboarding and verification | Accounts |
| 8.3 | As a brand owner, I want to invite teammates by username or phone and give them a role | Teammates host as the brand; the brand is shown as host and the person is recorded | Brand team, roles |
| 8.4 | As a brand, I want to know my verification status and what's missing | Checklist with status pill; badge on the brand's corner once approved | Verification |
| 8.5 | As a player, I want to see coins and cash separately and understand the difference | Coins: earned for hosting, never withdrawable; what they buy is open. Cash: winnings, withdrawable | Ledger |
| 8.6 | As a player, I want to add coins | Paystack top-up via verified webhook, idempotent | Payments |
| 8.7 | As a player, I want to withdraw cash to my bank | Payout rail pluggable per platform: bank transfer on iOS/web, vouchers or airtime on Android | Payments, policy |
| 8.8 | As a player, I want a full history of entries, wins, refunds and top-ups | Append-only ledger shown as history | Ledger |
| 8.9 | As a winner of a non-cash prize, I want to arrange delivery with the brand and confirm receipt | Status: awarded → arranged → delivered / disputed; nudges on day 3 and 7 | Fulfilment, nudges |
| 8.10 | As a player, I want to edit my interests, name, handle and photo | From Me | Profile |
| 8.11 | As a player, I want to control which notifications I get | Per-category toggles | Notification preferences |
| 8.12 | As a player, I want the app in light or dark, or matching my phone | Me › Settings › Appearance: System (default), Light, Dark. Every screen follows it, Home, onboarding, the party builder and the live round included; only the corner-unlocked reveal and win screens keep their own colour. Switching keeps you where you are. Applies at once, kept on this phone, no flash of the wrong theme at launch | Theme, settings |

## 9. Notifications

Every nudge is a worker-emitted event delivered as push when the app is closed and as an in-app banner when open, with identical content and deep link.

| # | Intent | Trigger | Rule |
| --- | --- | --- | --- |
| 9.1 | As a player, I want to be told 5 minutes before a party I'm in starts | T-5 for joined or hosted parties | Always; also T-1 if not in the room |
| 9.2 | As a player, I want to know my party went live without me | Round started, user not in room | Once per party |
| 9.3 | As a player, I want to know when one of my people joins my party | Someone in my people joins a party I'm in | Max 1 per party per hour, batched |
| 9.4 | As a player, I want to know when a party in my lane is filling up | ≥60% full, <10 min to go | Max 1/day; only if no party of mine in the next hour |
| 9.5 | As a player, I want to know when I'm @mentioned | Mention in party chat or DM | Always, batched per thread |
| 9.6 | As a player, I want to know when a rival overtakes me | H2H lead flips, or one of my people passes me on the Climb friends board | Max 1/day |
| 9.7 | As a player, I want a warning before my streak ends | 3h before midnight, daily not played, streak ≥ 2 | Once per day |
| 9.8 | As a player, I want to know how my Climb week ended | Week close, I played that week | Once per week; rank and people first, never the prize |
| 9.9 | As a winner or a brand, I want prize delivery prompts | Brand confirms; then day 3 and 7 if not delivered | To both sides |
| 9.10 | As a guest, I want a follow-up to keep my score | 24h after a guest game | Once |
| 9.11 | As a lapsed player, I want to hear what my people did | Day 3 and 7 with no session | Twice, then stop |
| 9.12 | As a brand, I want verification updates | Review approved or needs changes | Always |
| 9.13 | As a follower, I want to know when a corner I follow posts or goes live | Host post, or a party in that corner opens or starts | Per-corner bell; max 1 per corner per day for posts |
| 9.14 | As a host, I want to know when my corner unlocks or I'm one step away | A threshold met, or the last one met | Once per threshold |
| 9.15 | As a corner host, I want to know when followers reply to my post | Reply to my post | Batched per post |
| 9.16 | As a player or host, I want to know a party I was in was cancelled, and why | Any cancel (`party_cancelled`) | Once per party; to seated players and the host unless they did it; never a money word |
| 9.17 | As a player, I want to know the start time moved | The host moves the start or starts now (`party_rescheduled`) | Once per new start; quiet hours apply except within the hour before it |
| 9.18 | As a host, I want a nudge when my party isn't full near the start | T−`fillPromptMinutes`, seats empty, outside the leave lock (`party_fill_prompt`) | Once per start time; a live-party event |
| 9.19 | As a player, I want to know when someone messages me | A new DM line (`dm_message`); a brand's goes to its team | At most one per thread per 2 minutes, later lines folded in ("… and 3 more"); not while I have the thread open or have just read it, nor from someone I blocked or muted; a mention replaces it; outside the daily cap, quiet hours apply |
| 9.20 | As a crew member with alerts on, I want to know what's said there | A new crew line (`crew_message`) | As 9.19, at most one per crew per 5 minutes |
| 9.21 | As a player, I want to know a crew invited me | Crew invite (`crew_invite`) | Once per invite; opens it, to accept or decline; within the daily cap |

**Rules.** Opt-in is asked at the first concrete moment, never on launch. Per-category toggles. Global cap of 3 pushes a day outside live-party events and messages. Quiet hours 23:00–07:00 local except T-5 and live for parties I joined. Every push carries a reason and a deep link. No push leads with money. Send, open and dismiss are logged per nudge.

## 10. Rules every intent must respect

- **Lead with play, not money.** No screen or push leads with amounts paid out, pots or "win cash". Money appears only where it is a fact about a game in view. The app must read as a skill game.
- **Server is authoritative.** Round timing, scoring, prize settlement, seat allocation and flag thresholds are server-side. Correct answers and distributions never leave the server before a round closes.
- **Money is integer kobo in an append-only ledger** with idempotency keys; coins and cash are separate accounts; non-cash prizes are a fulfilment state machine, not a ledger entry.
- **Host-written disclosure.** Players are always told the questions are host-written. Whoever has seen a set cannot play it; the host never plays. No AI anywhere (ADR 0020).
- **Never fake presence.** "Online", "playing now" and "N in your round" must be true.
- **Cash is 18+** (ADR 0018 §9): prize parties (joining or hosting), Climb cash prizes and withdrawals need a date of birth showing 18+. Free parties and the Climb are open to everyone.
- **Demographics are private**: gender, date of birth and state are never on a profile or shown to anyone, and are counted only in aggregate.
- **Guests** play and chat only; no saved score, no prizes, no coins; allowed only for free parties with no cash to be won.
- **Chat scope.** No general chat room. Party chat is open in the lobby, on standings and after; closed during question and reveal.
- **No blank Home.** Every state has a next move.
- **Nothing asked twice.** Anything collected in onboarding is editable from Me.
- **One theme across the app.** Every screen follows the player's theme (System, Light or Dark), onboarding, the party builder and the live round included; only the corner-unlocked reveal and win screens keep their own colour in both. Text passes 4.5:1 in both themes.
- **Fits every phone.** From 320 × 568 up, and at larger text sizes: nothing runs off the side, anything taller than the screen scrolls, and the main action stays on screen.
- **People follow corners, not each other.** Ties between people come from crews, contacts and finishing a party together.

## 11. Open questions for architecture

- [ ] Host entity: `created_by_user` + nullable `brand` with a host-type flag, or a `hosts` table that is a user or a brand. Decide at party creation; write an ADR.
- [x] Questions: decided (ADR 0020): host-written only, no AI; the flag share and floor that void a question are admin config.
- [ ] Concurrency targets for load testing: parties in flight, players per party, rounds per second.
- [ ] Sign-up bonus: a fixed admin-set amount, or none.
- [x] Voice notes: decided (ADR 0007): 60 s cap and 1.5 MB (config), kept 90 days then deleted from storage (the line stays as expired); moderated only when someone reports one (no transcription, ADR 0020).
- [ ] Payout rail per platform and the Play Store policy boundary for cash withdrawal on Android.
- [x] Leaderboard scope beyond friends and everyone: crews done (row 6b, ADR 0008: Climb points plus party points from bragging-rights parties, weekly champion); interest communities later on the same scope key.
- [ ] Presence: what counts as "in the room" for live nudges and early-start decisions.
- [ ] Corners (ADR 0012): anti-farming for new players brought (verified email, unseen device, plays a party someone else hosted?); default unlock thresholds; the played-with window; whether a corner's follower list is public; level perks.

## Party templates (ADR 0020; replaces ADR 0015's)

**Host**

| # | The host wants to… | What the app does |
|---|---|---|
| T1 | throw a quiz for an occasion (Ada's 25th, a bridal shower) without starting from nothing | Questions opens on Templates: the occasions admins have published, each with a pitch and how many questions. One tap prefills the questions, their suggested options where there are some, the pace and the cover. |
| T2 | ask questions only they know the answer to ("What's Ada's go-to order?") | Every question is theirs to finish: they write or keep the options and always mark the right one. |
| T3 | make it their own | Edit, reorder or delete anything; add their own questions. At least 3 to publish. |
| T4 | know what they're signing up for | A plain line: "You wrote the answers, so you're hosting this one." |
| T5 | put up a prize or keep it free | The Stakes scene works as usual; a template party can be free (guests welcome) or carry the host's prize with the fee shown. |

**Player**

| # | The player wants to… | What the app does |
|---|---|---|
| T6 | know it's a fair game | The lobby says "Host-written", and the host isn't playing. |
| T7 | play it like any party | Same three beats (question, reveal, standings), chat on standings, the same scoring. |
| T8 | get paid if they win | Prizes pay out as normal. A cash prize won by someone linked to the host (one of their people, or the same device or network) above the admin's threshold waits for an admin to clear it. |

**Admin**

| # | The admin wants to… | What the app does |
|---|---|---|
| T9 | add, edit, reorder, hide or remove templates without a release | Templates are versioned data in the console, with a preview that names what a host would have to fix; every save takes a reason. Removing one never changes parties already made from it. |
| T10 | catch a host feeding a prize to a friend | The held-prize queue: who's linked to the host and how. One admin clears or rejects, with a reason. |
| T11 | see bad questions | Flagged questions: what players flagged, by reason, and which were voided; the host is reachable from the moderation queue. |
| T12 | decide who runs the console (super admin) | Admins: everyone with a role, since when and who gave it; make admin, make super admin, remove, each with a reason. There is always one super admin left; removing a role takes the payment permissions and the Contestly team place with it. |
| T13 | run Contestly's own parties and their prizes (super admin) | Contestly: its team (admins only), the per-party limit and the monthly budget, this month's spend and what's left, each funded party with who published it. A team member's builder says which limit refused a prize and what's left. |

**How it plays:** pick an occasion (or start from scratch) → write or finish every question and mark the right answers → set the pace → keep it free or put up a prize (the fee shown) → you host, you don't play → friends join and play like any party → prizes pay out, unless a linked winner's cash prize is held for an admin → your questions stay with that party.
