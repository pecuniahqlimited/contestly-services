import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { db, parties } from "@contestly/db";
import { publicWebUrl } from "../publicWebUrl.js";
import { limit } from "../redis.js";

/**
 * A party's share link, `${PUBLIC_WEB_URL}/p/<id>` (partyLinks in invites.ts), as a page with link-preview (Open
 * Graph) tags: WhatsApp, iMessage, X and the rest read them without running the web app's JavaScript, so the
 * preview has to come from a server. Deploy routes /p/* on the web host here (deploy notes). The page names the party
 * and "Play on Contestly" with the app's image, never an amount (lead with play, not money), then sends a person on
 * to the party's page in the web app, which does the rest (sign-in, a guest join, a party that's over).
 * Public, no session: anyone with the link may see the party's name, as they would by opening it.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITE = "Contestly";
export const SHARE_DESCRIPTION = "Play on Contestly";
/** In the web build's public folder (contestly-app). */
const IMAGE_PATH = "/og-image.jpg";
/** 1200 × 630, the size every preview crops to. */
const IMAGE_WIDTH = 1200;
const IMAGE_HEIGHT = 630;
/** Previews are cached by the apps that fetch them; a renamed party shows its new name within the hour. */
const CACHE_SECONDS = 3600;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** `id` null (not a party id): the page names the app and sends people to its front door. */
export function sharePageHtml(p: { title: string | null; id: string | null }, base: string): string {
  const title = escapeHtml(p.title ?? SITE);
  const page = p.id ? `${base}/p/${p.id}` : base;
  const party = p.id ? `${base}/party/${p.id}` : base;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · ${SITE}</title>
<meta name="description" content="${SHARE_DESCRIPTION}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="${SITE}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${SHARE_DESCRIPTION}">
<meta property="og:url" content="${page}">
<meta property="og:image" content="${base}${IMAGE_PATH}">
<meta property="og:image:width" content="${IMAGE_WIDTH}">
<meta property="og:image:height" content="${IMAGE_HEIGHT}">
<meta property="og:image:alt" content="Contestly">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${title}">
<meta name="twitter:description" content="${SHARE_DESCRIPTION}">
<meta name="twitter:image" content="${base}${IMAGE_PATH}">
<script>location.replace(${JSON.stringify(party).replace(/</g, "\\u003c")});</script>
</head>
<body>
<p><a href="${party}">${title}: ${SHARE_DESCRIPTION}</a></p>
</body>
</html>
`;
}

export async function sharePageRoutes(app: FastifyInstance) {
  // Its own limit, not the signed-out one: every click arrives from the web droplet's Caddy (limits.ts).
  app.get("/p/:id", { config: { rateLimit: false } }, async (req, reply) => {
    await limit("share-page", req.clientIp, app.limits.sharePagePerMinute, 60);
    const { id } = req.params as { id: string };
    // An unknown party still gets a page (the app says what's wrong), just not a name.
    const partyId = UUID.test(id) ? id : null;
    const [row] = partyId ? await db.select({ title: parties.title }).from(parties).where(eq(parties.id, partyId)).limit(1) : [];
    return reply
      .type("text/html; charset=utf-8")
      .header("cache-control", `public, max-age=${CACHE_SECONDS}`)
      .send(sharePageHtml({ title: row?.title ?? null, id: partyId }, publicWebUrl()));
  });
}
