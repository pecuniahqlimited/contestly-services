/**
 * npm run contestly:brand: the platform brand, Contestly, on a database that has none (staging, a fresh dev
 * database): a verified brand account with the handle contestly, nobody signing in as it, no team, its corner
 * unlocked and official, everything logged as the system. Idempotent: run it again and nothing changes. In
 * production Contestly_HQ arrives as it through the old app's import (npm run migrate:legacy) instead.
 */
import { ensurePlatformBrand, sql } from "@contestly/db";

try {
  const { brandId, created } = await ensurePlatformBrand();
  console.log(created ? `Contestly created: ${brandId}` : `Contestly is already here: ${brandId}`);
  await sql.end();
} catch (e) {
  console.error("contestly:brand failed:", e instanceof Error ? e.message : e);
  await sql.end({ timeout: 5 });
  process.exit(1);
}
