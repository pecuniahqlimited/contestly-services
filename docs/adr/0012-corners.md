# ADR 0012: People follow corners, not each other

Status: accepted (3 Nov 2026). Roadmap row 6c. Supersedes the person-follow parts of ADR 0008.

## Context

The reason people come to Contestly is the hosts who run good parties. Following other players adds a social graph that mostly duplicates crews, contacts and "played together", and it spreads people's attention thin. The current Lovable app already has host Corners (the Hall), and its hosts have followers we want to keep.

## Decision

1. **A corner is a host's home, one per account.** It holds Up next, Winners, a weekly Regulars board and host posts. Anyone can host a party without a corner.
2. **Corners are earned.** Unlocking needs all four thresholds from versioned admin config, counted over all time:
   - **P = 5** finished parties hosted;
   - **R = 4** real players in a party for it to count (signed in, actually played, host excluded);
   - **D = 20** distinct real players across the counted parties;
   - **N = 5** new players brought.

   A new player is someone whose first finished party on Contestly was hosted by this host, or who signed up from this host's invite. N measures how many new people a host brings to the app, so a host can't unlock by running the same four friends through five parties. Unlocking is automatic the moment all four are met.
3. **Anti-farming for N, without making anyone wait.** A new player counts for a host as soon as they finish that host's party, if they signed up with a **verified email** and their **device hasn't been seen on another account** (a soft signal on the web build, not proof). Each new player counts for one host only, the first. There is no requirement to play elsewhere first, so unlocking is never delayed. Instead:
   - every unlock records which players made up N, and raises an info alert so admins can spot-check it;
   - an unlock where several of the N players share an IP or device cluster with each other or with the host raises a warning instead;
   - an admin can revoke a farmed corner (logged, with a reason); banning the new-player accounts removes them from N.
4. **Two ways to a corner without earning it** (revised 3 Nov 2026):
   - **Verified brands** get one on approval (row 8), with no unlock.
   - **An admin can grant one** (`POST /admin/corners/grant { userId, reason }`) to any signed-up, unbanned account, whatever its progress: for launch partners, hosts we invite, or a host the thresholds don't fit. It creates the corner if there isn't one (named after them, lane from their parties or none, the default colour) and unlocks it at level 1. The corner records who granted it, when and why, so admin views show it as *granted*, not *earned*; public responses don't change. The grant is logged in the admin log and raises an info alert, like an earned unlock, and the host gets the unlock celebration and the "Your corner is open" nudge. An already unlocked corner is refused (`corner_already_unlocked`); a revoked one is restored, not granted (`corner_revoked`). Progress keeps being tracked, and revoke and restore work as for any corner.
5. **Follows point at corners.** The follows table becomes corner follows, and per-follow alerts become per-corner alerts (on by default). Follower counts live on corners. Profiles have no follow button.
6. **A corner's follower list is public.** Anyone viewing a corner can see its count and its list of followers, with "N of your people follow this corner" on top; seeing who's there is a reason to join. Each person can see their own follows. (A per-person setting to leave themselves off follower lists can come later if people ask for it.)
7. **Social ties between people come from play and contacts**, not follows. *Your people* are crew mates, matched contacts, and people you've finished a party with in the last **30 days** (config). Your people replace "people you follow" on the friends board, in mutuals, in nudges 9.3 and 9.6, and in the lobby's "who's in".
   **People you message each other with** (22 Dec 2026) are your people too: a DM whose request either side accepted (by answering it or replying), or a DM that was never a request in which both have written (a challenge card is its challenger's line). No time limit: the tie lasts while the DM stands with both sides open. A pending or declined request isn't one, a block either way removes it at once, and a brand's DMs never make anyone its people. It lives in `yourPeople()` and `connectedTo()` through `dmTieSql()` (`packages/db/src/social.ts`), read from `chat_members.accepted_at` and `wrote_at` with a partial index (migration 0084), so every reader (the boards, mutuals, search, crew invites and "only my people", party invites, nudges, the DM rule's `talking`) gets it. Each person's closest tie is shown as `relationship`: in your crew, in your contacts, **you message each other**, played with you (`GET /me/people`, people search, follower asks). Following a corner still opens nothing.
   **Crew invites reach past your people** (22 Dec 2026): a crew's creator and admins can invite any signed-up, live person found by handle, not only their people. The invitee's `crew_invites_from` (Me › Privacy: anyone, the default, or only my people) can refuse it (403 `invites_people_only`); someone who said no to that crew isn't asked again for 30 days (409 `recently_declined`; a block that takes an invite away isn't a no); and one inviter sends at most `crewInvitesToStrangersPerDay` (20, social config) to people they aren't connected to in any 24 hours, across crews (429 `invite_limit`). Never guests, brands, sims (for real people), system or banned accounts, nor across a block (403 `cannot_invite`). The invite keeps whether the two were connected, so a stranger's reads "You haven't played together yet."
8. **DMs.** `dmPermission()` drops "the recipient follows you" and adds "you're contacts". Shared crew and "finished a party together" stay. Everyone else gets a message request. The brand rule is unchanged.
9. **Host posts are text only in v1.** No images, voice or video, to keep storage and moderation small. Followers can react with a fixed set of emoji and reply one level deep. Replies go through the chat pipeline (profanity mask, rate limit, report). The host can delete a reply or mute a follower in their corner. This is the only thread outside party, DM and crew chat; it is tied to a post, so it doesn't break the "no general chat room" rule.
10. **Parties tab.** Public parties from hosts without a corner still show. Until the recommendation service (row 7) defines ranking, the tab sorts by starting soonest, with parties filling up first.
11. **Levels.** Unlocking gives level 1. Levels after unlock (thresholds and perks) are admin config, built over time; none ship with perks at launch. Perks will never be money perks.
12. **Corners are not taken away for inactivity.** A corner that goes quiet drops out of recommendations. A ban removes it, and so can an admin revoking a farmed unlock.
13. **Corner search and the official tick** (added 19 Dec 2026). `GET /corners?q=&lane=&cursor=` searches shown corners only (unlocked, not archived, the owner not banned; sims only for sims): `q` is a folded prefix of the corner's name, of a word of it or of the owner's handle, `lane` filters by lane; official corners first, then the caller's lanes, then most followed; 20 a page, with the same rows as suggested plus `official`. `corners.official` is set by an admin only (`PUT /admin/corners/:id/official { official, reason }`, logged as `corner.official`); it's on every corner shape (the page, suggested, search, follows, a party's host corner), and official corners are always shown and pinned first in suggested (reason `official`, followed or not) and in search. It's a mark of who runs the corner (Contestly or a partner), not a level or a perk.
14. **Migration (row 11b).** The current app's corners (Contestly_HQ, Prince, Chika, August, Sammie) are created already unlocked, with their followers carried over as corner follows.

## Consequences

- 6b's follow work is repointed, not thrown away: the follows table, alerts, feed and mutuals change their target. The friends board and `dmPermission()` change their inputs. The app's follow buttons on profiles and in the lobby become "Follow corner", shown only when the host has one.
- "Played with" becomes a first-class relationship. It needs a read model (pairs who finished a party together, with the last date) that the boards, DMs and nudges share.
- Unlock progress (P, R, D, N with who counted) needs its own read model, updated as parties finish, so a host can see how close they are.
- The feed gains a new item type (host posts) with replies, reactions and moderation.
- Public follower lists mean following a corner is visible to others; the app should say so where you follow.

## Not decided here

- Level thresholds and perks (admin config, later).
- Parties tab ranking (row 7).
- Whether people can hide themselves from follower lists (later, if asked for).
