# ADR 0020: Host-written questions only, no AI

Status: accepted (28 Nov 2026). Roadmap row 2b. Written in the planning chat as "ADR 0019"; renumbered to 0020 because 0019 is Challenges in the repo. Replaces the generation, verification, retrieval and sealed-mode parts of ADR 0002 and ADR 0003, ADR 0016 (question providers) entirely, and supersedes ADR 0015 (party templates) except where this ADR keeps its rules. Removes voice-note transcription from ADR 0007. Amends ADR 0019 (challenges): they become Climb head-to-heads (decision 13).

## Context

Every party question was going to come from an AI engine: a brief or a file in, a generated, fact-checked set out, with a sealed mode so the host could play their own party. We're changing direction. Generation costs money on every party, quality depends on a model we don't control, and the best party questions (about the people in the room) are ones no engine can write or check anyway. We want the product simple: the host writes the questions, and Contestly helps with templates.

## Decision

1. **No AI anywhere.** No question generation, no verification by a model, no embeddings (retrieval and semantic dedupe go), no model-based safety filter, no voice-note transcription. Recommendations stay rules and weights (they never used a model).
2. **Every question is written by the host.** The host writes each question, its options and marks the correct one. From scratch, or starting from a template.
3. **Templates are a head start, not a question source.** A template is a fixed, prefilled list for an occasion (birthday, bridal shower, couples' hangout, game night, office party, reunion at launch). Each question has its text and, where the admin chooses, suggested options; the host always sets the correct answer and can edit, add, delete or reorder anything. Templates are versioned admin config like About you: admins add, edit, reorder, hide and remove them without a release, with a preview, every change logged with a reason. Each has a name, a one-line pitch, an occasion, a cover, default pace and its questions. The catalogue grows by adding templates over time, not by pooling questions. A party keeps its own copy, so editing or removing a template never changes a party made from it. The starting set is seed data written by the team.
4. **The host never plays their own party.** Every party is what ADR 0003 called curate mode: the host, the host's team and anyone who has seen the set can't play it. Sealed mode, the start-time re-check against the roster and reserve questions are removed. "Your role" is no longer a choice in the builder.
5. **Stakes: free or host-funded only.** No entry fees and no pooled pots. A party is free (bragging rights, open to guests) or the host puts up the prize (cash, or for a verified brand a product or experience). The pooled code paths (entry charge, seat refunds, pooled split, rake) stay in the code, switched off by config (`entriesEnabled: false` in the party limits), so they can return without a rebuild.
6. **A platform fee on host-funded cash prizes**, set in the admin party limits (rate, minimum, maximum; logged and versioned like the rest of the limits, and copied onto the party at creation). It's charged to the host on top of the prize and held with it at creation (`party_fund:<id>`), shown in the Stakes scene before publishing (`GET /parties/limits`), taken at settlement and released with the prize on a cancel. Whether brand goods prizes carry a fee is not decided here.
7. **Coins reward hosting.** Bonus coins are earned for hosting parties that count (ADR 0012's real-player rule, so they can't be farmed), paid by the worker after settlement under one key per party, with the amount and a daily cap in admin config. Coins stay non-withdrawable. What coins can be spent on, now that there are no entries, is open (below).
8. **Checks without a model.** Question and option text goes through the same word list as the chat profanity mask; a hit blocks publishing and points the host at the question (by index). Players flag as before (wrong answer, more than one right, unclear, out of date, inappropriate). Past the threshold a question is voided: removed from scoring for everyone in that party, with no replacement. Inappropriate flags and voids land in `moderation_items`. Voice notes are moderated only when someone reports one; an admin listens to it in the queue.
9. **Money moving to friends.** Host-funded cash prizes are the only way money moves between people in a party, so ADR 0015's link check stays for them: a winner linked to the host (one of the host's people, or sharing an install id or IP) whose prize is above a config threshold has it held, credited but not withdrawable, until an admin clears it (one admin, a reason, logged), with a warning alert. ADR 0015's outlier check and the cap on the share of host-written questions are dropped: every question is host-written.
10. **Questions stay with their party.** There is no shared bank. A party's questions are stored with it, created/edited/reordered/deleted by the host's team before start, visible to the host's team before start and to players only round by round. At least 3 questions, each with one correct option, to publish.
11. **Disclosure.** The lobby and the game screen say "Host-written". The answer explanation (ⓘ) shows only if the host wrote one.
12. **Formats.** Pick one only at launch. The other graders (pick all, order, match, picture) stay in `packages/game`; offering them to hosts is later, and a picture round would need host image uploads with moderation.

## Consequences

- The builder becomes five scenes: About (name, cover, lane picked by hand) → **Questions** (opens on Templates, occasion cards with pitch and question count; a "From scratch" tab starts an empty set; both land in the same editor: question cards with four options, tap one to mark correct, add, delete, reorder; a template's suggested options prefilled) → Pace (seconds per question) → Stakes (free or a host prize, with the fee shown) → Doors (public/private). Difficulty, formats, the brief, file uploads, periods/recent events, "Your role" and the Forge go.
- `apps/questions` loses everything it did: brief → spec, file reading and chunks, `Generator`/`Verifier`/`Embedder`, the provider registry and AI routing by stakes (ADR 0016, migration 0064), the verification cache, retrieval, dedupe, the gate, reserves, retirement from play stats, the eval scripts. What's left (templates as config, a party's questions, validation, the void) is plain reads and writes, so it moves into `api` and `realtime`, and the service is retired. Drop the pgvector extension in a migration once nothing uses it.
- The admin question queue and the AI providers page become Templates plus Flagged questions.
- The worker loses transcription and generation jobs. The `Transcriber` interface and its mock go.
- Settlement gains the platform fee and the held-prize state for linked winners; pooled settlement stays behind its switch.
- Open question 2 (question generation, first model) is closed. The LLM cost question goes away.
- The ~107k questions in the current app are not imported (ADR 0018).
- Guests can join any free party, template or not.
- Sims: `sim:hosted` (template → edit → publish → players → a flag-void → settle with the fee) replaces `sim:sealed`, `sim:curate` and the template sim; `sim:stakes` covers the fee and the linked-winner hold; `sim:chat` loses the transcript step.

13. **Challenges become Climb head-to-heads** (decided 30 Nov 2026; amends ADR 0019). A challenge is no longer a party: with no AI and no sealed mode, a challenger can't play a question set they didn't write. Instead:
    - The challenger plays a Climb run (or picks a run they played today) and dares one or more people to beat it. Each invitee plays **the same run**: the same ladder version, the same seed, and the same words. The challenge stores whatever makes the run reproducible, including the word picks, because the word list's "not met lately" choice differs per player.
    - It's asynchronous: an invitee plays any time before the invite expires (the existing expiry range in `app_config` "challenges"). There's no join window and no live room.
    - **Free only.** Nothing is staked and no money moves.
    - **Challenge runs don't count towards Climb points**, daily best, streak or weekly boards, so replaying a known run can't farm the board. They do count for head-to-head records and the feed.
    - The rest of ADR 0019 stays: who can be challenged (`dmPermission()`, never brands or guests or banned accounts), `challengesPerDay`, the DM party card (now a run card: the challenger's stages and points, then each invitee's result as they finish, with scores hidden until the viewer has played, intents 6.2), and the console's Challenges page.
    - Party challenges (`POST /parties` with `challenge`, `GET /challenges/preset`, the challenge join window, `party_challenges` rows) go. Existing rows from dev can be dropped.

## Not decided here
- What coins can be spent on (for example a coins prize in a host's party, or cosmetics). Until then they are earned and shown, nothing more.
- A fee on brand goods prizes.
- Bringing back entry fees (the switch is there; the rules around host-written questions and pooled money would need their own ADR).
- Formats beyond pick-one for hosts. Brand templates (product knowledge, product launch) come back as host-written templates for verified brands.
