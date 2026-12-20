/**
 * Every HTTP rate limit, from the environment, with production defaults here. Signed-in requests are
 * limited per user (Nigerian carriers put many people behind one CGNAT address, so an IP is not a person);
 * signed-out requests per real client IP (clientIp.ts). Sign-in has its own tighter limits on top.
 * Dev raises them in .env so the sims can run at once (see .env.example).
 */
const int = (name: string, fallback: number, env = process.env): number => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer (got "${raw}")`);
  return n;
};

export interface Limits {
  /** Per signed-in user (guests included), per minute, across every route. */
  userPerMinute: number;
  /** Per client IP for requests with no session, per minute. */
  ipPerMinute: number;
  /** Sign-in codes sent: per client IP and per email, per hour (the per-email limit is what protects inboxes). */
  codeSendsPerIpPerHour: number;
  codeSendsPerEmailPerHour: number;
  /** Sign-in codes checked: per client IP and per email, per 10 minutes (each code also dies after 5 wrong tries). */
  codeChecksPerIpPer10Min: number;
  codeChecksPerEmailPer10Min: number;
  /** Google/Apple starts and one-time-code exchanges, per client IP per 10 minutes. */
  oauthPerIpPer10Min: number;
  /** New guest rows (a first anonymous session) per client IP per hour: guests are users, so each new one would get a fresh per-user limit. */
  guestsPerIpPerHour: number;
  /** Not a limit: an admin alert (warning, code_sends_spike) when the codes sent in one clock hour, everyone together, pass this. */
  codeSendsAlertPerHour: number;
  /** Reports filed per user per hour (POST /reports). */
  reportsPerHour: number;
  /** People searches per user per minute (GET /users/search, and the corner follow-ask search). */
  peopleSearchPerMinute: number;
  /** Share pages (GET /p/:id) per client IP per minute, instead of the signed-out limit (see below). */
  sharePagePerMinute: number;
}

/**
 * Why these defaults:
 * - 600 a minute per user (10 a second, sustained). A live party's answers and chat go over the party
 *   room's WebSocket, not HTTP, and have their own limits there; over HTTP a player is at most answering
 *   Climb rounds (about one a second at the fastest) while the app refreshes a few screens. That's well
 *   under 100 a minute, so 600 never touches a real player and still caps a runaway client or script.
 * - 300 a minute per IP with no session. Signed-out traffic is only the first screens and share pages
 *   (the app gets an anonymous session at once, and from then on it's per user), but one CGNAT address can
 *   carry thousands of people opening the app, so this stays generous.
 * - Sign-in sends: 5 per email an hour is what protects an inbox from mail bombing. 500 per IP an hour,
 *   because one carrier CGNAT address can carry a city signing in at once, and when Firebase won't give
 *   the app an anonymous session the email code is the way in; spraying from many addresses is caught by
 *   the global alert below. Checks: 15 per email and 200 per IP per 10 minutes, on top of a code's 5 tries.
 * - 300 new guests per IP an hour. Every new anonymous session would otherwise start a fresh per-user
 *   budget; 300 is generous for one CGNAT address (Firebase itself allows 100 new accounts per IP an hour
 *   by default, and that quota can be raised in its console, so ours mostly stops tokens minted
 *   elsewhere and brought to one address).
 * - 20 reports per user an hour. Someone being harassed in a busy party can report every line they see; past
 *   that it's someone using reports as a weapon, and holds count distinct reporters anyway.
 * - 60 people searches per user a minute. The app searches as you type (debounced), so a person looking for a
 *   few friends makes a dozen or two; past 60 a minute it's someone walking the user list. Use past
 *   three-quarters of it is logged (heavy use) before anything is refused.
 * - 3,000 share pages a minute per client IP, in place of the 300 signed-out one. The web build is served from its
 *   own droplet, whose Caddy forwards /p/* to the API, so every share click arrives from that droplet's address and
 *   this works as one limit for everyone. A share page is one lookup by primary key, cached by the apps that preview
 *   it for an hour; 3,000 a minute (50 a second) is far past a party link going round WhatsApp and still caps a script.
 * - The code-send alert at 2,000 an hour across everyone: sends cost money and a sudden spike is either
 *   a launch moment or someone spraying addresses from many IPs; either way an admin should know.
 */
export const limitsFromEnv = (env = process.env): Limits => ({
  userPerMinute: int("RATE_LIMIT_USER_PER_MINUTE", 600, env),
  ipPerMinute: int("RATE_LIMIT_IP_PER_MINUTE", 300, env),
  codeSendsPerIpPerHour: int("RATE_LIMIT_CODE_SENDS_PER_IP_PER_HOUR", 500, env),
  codeSendsPerEmailPerHour: int("RATE_LIMIT_CODE_SENDS_PER_EMAIL_PER_HOUR", 5, env),
  codeChecksPerIpPer10Min: int("RATE_LIMIT_CODE_CHECKS_PER_IP_PER_10_MIN", 200, env),
  codeChecksPerEmailPer10Min: int("RATE_LIMIT_CODE_CHECKS_PER_EMAIL_PER_10_MIN", 15, env),
  oauthPerIpPer10Min: int("RATE_LIMIT_OAUTH_PER_IP_PER_10_MIN", 120, env),
  guestsPerIpPerHour: int("RATE_LIMIT_GUESTS_PER_IP_PER_HOUR", 300, env),
  codeSendsAlertPerHour: int("ALERT_CODE_SENDS_PER_HOUR", 2000, env),
  reportsPerHour: int("RATE_LIMIT_REPORTS_PER_HOUR", 20, env),
  peopleSearchPerMinute: int("RATE_LIMIT_PEOPLE_SEARCH_PER_MINUTE", 60, env),
  sharePagePerMinute: int("RATE_LIMIT_SHARE_PAGE_PER_MINUTE", 3000, env),
});
