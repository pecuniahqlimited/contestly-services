/**
 * The web app's own address (PUBLIC_WEB_URL): every link the API hands out that people open outside the app (a party's
 * share link, an emailed invite, the share page's preview image) is built from it, so they're absolute and point at
 * the real site. Outside dev it must be set to an absolute https URL that isn't the dev placeholder, or the API
 * refuses to start (assertPublicWebUrl), rather than handing out links that go nowhere.
 */
const DEV_PLACEHOLDER = "https://contestly.invalid";

const trimmed = (env: NodeJS.ProcessEnv) => (env.PUBLIC_WEB_URL ?? "").trim().replace(/\/+$/, "");

/** The web app's base URL, no trailing slash. In dev without one set, the placeholder. */
export const publicWebUrl = (env: NodeJS.ProcessEnv = process.env) => trimmed(env) || DEV_PLACEHOLDER;

/** At startup: in production, PUBLIC_WEB_URL must be a real absolute https URL. */
export function assertPublicWebUrl(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== "production") return;
  const url = trimmed(env);
  if (!url) throw new Error("PUBLIC_WEB_URL must be set in production (the web app's address: share links and emailed invites are built from it)");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`PUBLIC_WEB_URL must be an absolute URL (got "${url}")`);
  }
  if (parsed.protocol !== "https:") throw new Error(`PUBLIC_WEB_URL must be https in production (got "${url}")`);
  if (parsed.hostname.endsWith(".invalid")) throw new Error(`PUBLIC_WEB_URL is still the dev placeholder (${url})`);
}
