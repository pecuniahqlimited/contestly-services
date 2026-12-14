import { describe, expect, it } from "vitest";
import { sharePageHtml, SHARE_DESCRIPTION } from "../src/routes/sharePage.js";
import { assertPublicWebUrl, publicWebUrl } from "../src/publicWebUrl.js";

const BASE = "https://play.contestlyapp.com";
const ID = "0b6c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d";

describe("the share page", () => {
  it("names the party and Contestly, with absolute links and the image, and sends people to the party", () => {
    const html = sharePageHtml({ title: "Tolu's 30th", id: ID }, BASE);
    expect(html).toContain(`<meta property="og:title" content="Tolu&#39;s 30th">`);
    expect(html).toContain(`<meta property="og:description" content="${SHARE_DESCRIPTION}">`);
    expect(html).toContain(`<meta property="og:url" content="${BASE}/p/${ID}">`);
    expect(html).toContain(`<meta property="og:image" content="${BASE}/og-image.png">`);
    expect(html).toContain(`location.replace("${BASE}/party/${ID}")`);
  });

  it("escapes a title that tries to be markup", () => {
    const html = sharePageHtml({ title: `"><script>alert(1)</script>`, id: ID }, BASE);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });

  it("never mentions money", () => {
    const html = sharePageHtml({ title: "Quiz night", id: ID }, BASE);
    expect(html).not.toMatch(/₦|naira|cash|win|prize|pot/i);
  });

  it("without a party: the app's name and its front door", () => {
    const html = sharePageHtml({ title: null, id: null }, BASE);
    expect(html).toContain(`<meta property="og:title" content="Contestly">`);
    expect(html).toContain(`location.replace("${BASE}")`);
  });
});

describe("PUBLIC_WEB_URL", () => {
  it("is trimmed of a trailing slash, with a placeholder in dev", () => {
    expect(publicWebUrl({ PUBLIC_WEB_URL: "https://play.contestlyapp.com/" } as NodeJS.ProcessEnv)).toBe(BASE);
    expect(publicWebUrl({} as NodeJS.ProcessEnv)).toBe("https://contestly.invalid");
  });

  it("must be a real absolute https URL in production, and isn't checked in dev", () => {
    const prod = (PUBLIC_WEB_URL?: string) => ({ NODE_ENV: "production", PUBLIC_WEB_URL }) as NodeJS.ProcessEnv;
    expect(() => assertPublicWebUrl(prod())).toThrow(/must be set/);
    expect(() => assertPublicWebUrl(prod("play.contestlyapp.com"))).toThrow(/absolute/);
    expect(() => assertPublicWebUrl(prod("http://play.contestlyapp.com"))).toThrow(/https/);
    expect(() => assertPublicWebUrl(prod("https://contestly.invalid"))).toThrow(/placeholder/);
    expect(() => assertPublicWebUrl(prod(BASE))).not.toThrow();
    expect(() => assertPublicWebUrl({} as NodeJS.ProcessEnv)).not.toThrow();
  });
});
