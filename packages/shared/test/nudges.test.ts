import { describe, expect, it } from "vitest";
import {
  DEEP_LINKS, MoneyInNudge, chatSnippet, NUDGE_KINDS, parseThreadLink, NUDGE_KIND_NAMES, actorsLine, inQuietHours, localClock, mentionsMoney, renderNudge, startOfLocalDay, togglesFromOff,
  CANCEL_REASONS, isLivePartyNudge, DEFAULT_NUDGE_CONFIG, deviceRegisterSchema, quietHoursIn, notificationSettingsPatchSchema, type NudgeData, type NudgeKind,
} from "../src/index.js";

const id = "00000000-0000-4000-8000-000000000001";
/** Neutral data for every kind: what the emitters record. */
const SAMPLE: { [K in NudgeKind]: NudgeData[K] } = {
  party_starting: { partyId: id, title: "Friday Night Quiz", minutes: 5 },
  party_live: { partyId: id, title: "Friday Night Quiz" },
  people_joined: { partyId: id, title: "Friday Night Quiz" },
  party_filling: { partyId: id, title: "Friday Night Quiz", lane: "Football" },
  corner_party: { partyId: id, title: "Friday Night Quiz", cornerId: id, cornerName: "Kemi's corner" },
  mention: { thread: { kind: "party", partyId: id }, where: "Friday Night Quiz chat" },
  dm_message: { threadId: id, senderName: "Kemi", handle: "kemz", text: "You around tonight?", more: 0, messageId: id, lastMessageId: id },
  crew_message: { threadId: id, senderName: "Kemi", crewId: id, crewName: "Lagos Quiz Crew", text: "Who's in?", more: 5, messageId: id, lastMessageId: id },
  crew_invite: { crewId: id, crewName: "Lagos Quiz Crew", inviterName: "Kemi", connected: false },
  corner_reply: { cornerId: id, postId: id },
  corner_follow_ask: { cornerId: id, cornerName: "Kemi's corner", hostName: "Kemi" },
  corner_open: { cornerId: id },
  rival: { by: "head_to_head", rivalHandle: "kemz", rivalName: "Kemi", them: 4, you: 3 },
  streak_risk: { days: 6 },
  party_cancelled: { partyId: id, title: "Friday Night Quiz", reason: "not_enough_players", forHost: false, joined: 1, needed: 2 },
  party_rescheduled: { partyId: id, title: "Friday Night Quiz", startsAt: "2026-12-05T18:30:00.000Z", when: "Sat 5 Dec at 7:30 pm" },
  party_fill_prompt: { partyId: id, title: "Friday Night Quiz", joined: 3, max: 5, minutes: 5, canStart: true },
  guest_follow_up: { partyId: id, title: "Friday Night Quiz" },
  win_back: { personName: "Kemi", personHandle: "kemz", what: "hosted 2 parties" },
  challenge_received: { challengeId: id, challengerName: "Ada", challengerHandle: "ada", message: "Bet you can't beat me" },
  challenge_finished: { challengeId: id },
  verification_update: { brandId: id, brandName: "Indomie", outcome: "approved" },
  prize_ready: { fulfilmentId: id, partyId: id, title: "Friday Night Quiz", brandName: "Indomie", for: "winner" },
  prize_delivery_due: { fulfilmentId: id, partyId: id, title: "Friday Night Quiz", brandName: "Indomie", day: 3, for: "brand" },
};

describe("chat lines in a push", () => {
  const dm = SAMPLE.dm_message;
  it("says who and what, and counts what folded in", () => {
    expect(renderNudge("dm_message", dm)).toMatchObject({ title: "Kemi", body: "You around tonight?", deepLink: "contestly://chats/dm/kemz" });
    expect(renderNudge("dm_message", { ...dm, more: 3 }).body).toBe("You around tonight? … and 3 more");
    expect(renderNudge("crew_message", SAMPLE.crew_message)).toMatchObject({ title: "Lagos Quiz Crew", body: "Kemi: Who's in? … and 5 more" });
  });
  it("folds a later line once, keeping the first one's words", () => {
    const next = { ...dm, text: "Hello??", messageId: "b", lastMessageId: "b" };
    const once = NUDGE_KINDS.dm_message.merge!(dm, next);
    expect(once).toMatchObject({ text: dm.text, messageId: id, lastMessageId: "b", more: 1 });
    expect(NUDGE_KINDS.dm_message.merge!(once, next)).toEqual(once); // the job retried
  });
  it("shows the first 80 characters on one line, never half an emoji", () => {
    expect(chatSnippet("  hi\n\nthere ")).toBe("hi there");
    expect(chatSnippet("a".repeat(80))).toBe("a".repeat(80));
    const long = chatSnippet("🎉".repeat(100));
    expect([...long]).toHaveLength(80);
    expect(long.endsWith("🎉…")).toBe(true);
  });
  it("still goes when the words, the name or the crew mention money, without them", () => {
    expect(renderNudge("dm_message", { ...dm, senderName: "Cash Kemi", text: "Send me ₦5,000" })).toMatchObject({ title: "A new message", body: "Sent a message" });
    expect(renderNudge("crew_invite", { ...SAMPLE.crew_invite, crewName: "Money Gang" }).title).toBe("Kemi invited you to their crew");
  });
  it("opens a brand's DM as the brand, and back", () => {
    const link = renderNudge("dm_message", { ...dm, brand: { id, name: "Indomie" } }).deepLink;
    expect(link).toBe(`contestly://chats/dm/kemz?as=${id}`);
    expect(parseThreadLink(link)).toEqual({ kind: "dm", handle: "kemz", brandId: id });
    expect(parseThreadLink(renderNudge("crew_invite", SAMPLE.crew_invite).deepLink)).toBeNull();
  });
});

describe("the no-money guard", () => {
  it.each(["Win ₦50,000 tonight", "₦200 entry", "Top prize: NGN 5000", "50k up for grabs", "1.5m naira", "10,000 to win", "cash prize", "win real money", "Your refund is in", "payout ready", "$20", "Jackpot quiz"])(
    "rejects %s", (text) => expect(mentionsMoney(text)).toBe(true));

  it.each(["Ada and 2 others joined Friday Night Quiz", "Friday Night Quiz starts in 5 minutes", "They reached stage 4", "Head to head: 4–3", "Your 6-day streak ends at midnight", "Spot the difference"])(
    "lets %s through", (text) => expect(mentionsMoney(text)).toBe(false));

  it("throws when copy mentions money, whoever wrote it (a party's title)", () => {
    expect(() => renderNudge("party_live", { partyId: id, title: "Win ₦100k" })).toThrow(MoneyInNudge);
  });

  it("every kind's own copy passes it", () => {
    for (const kind of NUDGE_KIND_NAMES) {
      const c = renderNudge(kind, SAMPLE[kind] as never, [{ id, name: "Ada" }, { id: "b", name: "Kemi" }, { id: "c", name: "Tunde" }]);
      expect(c.title.length).toBeGreaterThan(0);
      expect(c.deepLink).toMatch(/^contestly:\/\//);
      expect(c.reason.length).toBeGreaterThan(0);
    }
    expect(renderNudge("party_starting", { ...SAMPLE.party_starting, minutes: 1 }).title).toBe("Friday Night Quiz starts in a minute");
    expect(renderNudge("rival", { by: "climb", rivalHandle: "kemz", rivalName: "Kemi", stage: 4 }).title).toBe("Kemi climbed past your best");
    for (const outcome of ["approved", "changes_needed", "logo_approved", "logo_rejected"] as const) renderNudge("verification_update", { ...SAMPLE.verification_update, outcome });
    for (const side of ["winner", "brand"] as const) {
      renderNudge("prize_ready", { ...SAMPLE.prize_ready, for: side });
      renderNudge("prize_delivery_due", { ...SAMPLE.prize_delivery_due, for: side, day: 7 });
    }
  });

  it("a rejected logo carries the admin's note, unless the note would break the no-money rule", () => {
    const rejected = (note?: string) => renderNudge("verification_update", { ...SAMPLE.verification_update, outcome: "logo_rejected", note }).body;
    expect(rejected("The logo is another brand's")).toBe("The logo is another brand's");
    expect(rejected("x".repeat(300))).toHaveLength(140);
    expect(rejected("Looks like a ₦5,000 voucher")).toBe("See the reviewer's note in settings and send another.");
    expect(rejected()).toBe("See the reviewer's note in settings and send another.");
  });

  it("challenge copy: the challenger's message as the body unless it mentions money; never a score; the DM as the link", () => {
    expect(renderNudge("challenge_received", SAMPLE.challenge_received).body).toBe("Bet you can't beat me");
    expect(renderNudge("challenge_received", { ...SAMPLE.challenge_received, message: "Loser pays ₦2,000" }).body).toBe("Beat their Climb run. Tap to play.");
    expect(renderNudge("challenge_received", SAMPLE.challenge_received).deepLink).toBe("contestly://chats/dm/ada");
  });

  it("tells the challenger who played their challenge, batched, never the score", () => {
    const c = renderNudge("challenge_finished", SAMPLE.challenge_finished, [{ id: "a", name: "Ada" }, { id: "b", name: "Kemi" }, { id: "c", name: "Tunde" }]);
    expect(c.title).toBe("Ada and 2 others played your challenge");
    expect(c.body).not.toMatch(/\d/);
    expect(c.deepLink).toBe(`contestly://challenge/${id}`);
  });

  it("a cancel says why, with the real numbers, to the host and to players, and never mentions a refund", () => {
    for (const reason of CANCEL_REASONS) for (const forHost of [true, false]) {
      const c = renderNudge("party_cancelled", { ...SAMPLE.party_cancelled, reason, forHost });
      expect(`${c.title} ${c.body}`).not.toMatch(/refund|wallet|entry/i);
      expect(c.deepLink).toBe(`contestly://party/${id}`);
    }
    expect(renderNudge("party_cancelled", SAMPLE.party_cancelled).body).toBe("1 of the 2 players it needed joined. Find another party to play.");
    expect(renderNudge("party_cancelled", { ...SAMPLE.party_cancelled, forHost: true }).body).toBe("1 of the 2 players it needed joined. Reschedule it or start a new one.");
    expect(renderNudge("party_cancelled", { ...SAMPLE.party_cancelled, reason: "host_cancelled" }).title).toBe("The host cancelled Friday Night Quiz");
  });

  it("a moved start says the new time; a start now says how soon", () => {
    expect(renderNudge("party_rescheduled", SAMPLE.party_rescheduled).body).toBe("It now starts Sat 5 Dec at 7:30 pm.");
    expect(renderNudge("party_rescheduled", { ...SAMPLE.party_rescheduled, startingNow: { minutes: 1 } }).title).toBe("Friday Night Quiz is starting in 1 min");
  });

  it("the fill prompt counts who's in and offers start with N only when the host can", () => {
    expect(renderNudge("party_fill_prompt", SAMPLE.party_fill_prompt).title).toBe("3 of 5 players are in for Friday Night Quiz");
    expect(renderNudge("party_fill_prompt", SAMPLE.party_fill_prompt).body).toContain("Start with 3");
    expect(renderNudge("party_fill_prompt", { ...SAMPLE.party_fill_prompt, canStart: false }).body).not.toContain("Start with");
  });

  it("every kind has a category, and only a party about to start or running is a live-party event", () => {
    const live = NUDGE_KIND_NAMES.filter((k) => NUDGE_KINDS[k].livePartyEvent);
    expect(live.sort()).toEqual(["party_fill_prompt", "party_live", "party_starting"]);
    // A moved start is one only within the hour before the new start (quiet hours apply before that).
    const def = NUDGE_KINDS.party_rescheduled;
    const at = new Date(SAMPLE.party_rescheduled.startsAt).getTime();
    expect(isLivePartyNudge(def, SAMPLE.party_rescheduled, new Date(at - 30 * 60_000))).toBe(true);
    expect(isLivePartyNudge(def, SAMPLE.party_rescheduled, new Date(at - 2 * 60 * 60_000))).toBe(false);
  });
});

describe("thread links", () => {
  it("carry the thread's kind and reference, and read back the same", () => {
    const threads = [
      { kind: "dm", handle: "ada.o" }, { kind: "crew", crewId: id }, { kind: "party", partyId: id }, { kind: "corner_post", postId: id },
    ] as const;
    for (const t of threads) expect(parseThreadLink(DEEP_LINKS.thread(t))).toEqual(t);
    expect(DEEP_LINKS.thread({ kind: "dm", handle: "kemz" })).toBe("contestly://chats/dm/kemz");
  });

  it("anything else isn't a thread link", () => {
    for (const link of ["contestly://chats/x", "contestly://chats/crew/not-a-uuid", "contestly://chats/group/x", "contestly://party/" + id, "https://chats/dm/kemz"]) {
      expect(parseThreadLink(link)).toBeNull();
    }
  });

  it("mentions and corner replies link to their thread", () => {
    expect(renderNudge("mention", SAMPLE.mention, [{ id, name: "Ada" }]).deepLink).toBe(`contestly://chats/party/${id}`);
    expect(renderNudge("corner_reply", SAMPLE.corner_reply, [{ id, name: "Ada" }]).deepLink).toBe(`contestly://chats/corner_post/${id}`);
  });
});

describe("batched copy", () => {
  it("names one or two, then counts the rest", () => {
    expect(actorsLine([{ id: "a", name: "Ada" }])).toBe("Ada");
    expect(actorsLine([{ id: "a", name: "Ada" }, { id: "b", name: "Kemi" }])).toBe("Ada and Kemi");
    expect(actorsLine([{ id: "a", name: "Ada" }, { id: "b", name: "Kemi" }, { id: "c", name: "Tunde" }])).toBe("Ada and 2 others");
    expect(renderNudge("people_joined", SAMPLE.people_joined, [{ id: "a", name: "Ada" }, { id: "b", name: "Kemi" }, { id: "c", name: "Tunde" }]).title)
      .toBe("Ada and 2 others joined Friday Night Quiz");
  });
});

describe("time zones and quiet hours", () => {
  const q = DEFAULT_NUDGE_CONFIG.quietHours;
  // 03:30Z: 22:30 the evening before in New York (EST, UTC-5), 04:30 in Lagos.
  const at = new Date("2026-11-04T03:30:00Z");

  it("reads the wall clock where the person is", () => {
    expect(localClock(at, "America/New_York")).toEqual({ day: "2026-11-03", hour: 22, minute: 30 });
    expect(localClock(at, "Africa/Lagos")).toEqual({ day: "2026-11-04", hour: 4, minute: 30 });
  });

  it("is quiet from 23:00 to 07:00 their time, not Lagos time", () => {
    expect(inQuietHours(at, "Africa/Lagos", q)).toBe(true);
    expect(inQuietHours(at, "America/New_York", q)).toBe(false);
    expect(inQuietHours(new Date("2026-11-04T04:00:00Z"), "America/New_York", q)).toBe(true); // 23:00 NY
    expect(inQuietHours(new Date("2026-11-04T12:00:00Z"), "America/New_York", q)).toBe(false); // 07:00 NY
    expect(inQuietHours(new Date("2026-11-04T11:59:00Z"), "America/New_York", q)).toBe(true); // 06:59 NY
  });

  it("are shown on the person's clock, and as none when start and end are the same hour", () => {
    expect(quietHoursIn(q, "Africa/Lagos")).toEqual({ start: "23:00", end: "07:00", timeZone: "Africa/Lagos" });
    expect(quietHoursIn({ startHour: 9, endHour: 17 }, "UTC")).toEqual({ start: "09:00", end: "17:00", timeZone: "UTC" });
    expect(quietHoursIn({ startHour: 0, endHour: 0 }, "UTC")).toBeNull();
  });

  it("a day for caps starts at their midnight", () => {
    expect(startOfLocalDay(at, "America/New_York").toISOString()).toBe("2026-11-03T05:00:00.000Z");
    expect(startOfLocalDay(at, "Africa/Lagos").toISOString()).toBe("2026-11-03T23:00:00.000Z");
  });

  it("only takes zones the runtime knows", () => {
    const base = { platform: "ios", token: "t", appVersion: "1.0.0", permission: "granted" } as const;
    expect(deviceRegisterSchema.safeParse({ ...base, timeZone: "Europe/London" }).success).toBe(true);
    expect(deviceRegisterSchema.safeParse({ ...base, timeZone: "Mars/Olympus" }).success).toBe(false);
    expect(notificationSettingsPatchSchema.safeParse({}).success).toBe(false);
  });
});

describe("toggles", () => {
  it("are stored as what's off; everything else is on", () => {
    expect(togglesFromOff(["climb"])).toEqual({ parties: true, corners: true, people: true, messages: true, mentions: true, climb: false, account: true });
  });
});
