import type { FastifyInstance } from "fastify";
import { getPhoneConfig, getSocialConfig, offeredLaneNames } from "@contestly/db";
import type { PublicConfig, PublicEnvConfig } from "@contestly/shared";
import { signInMethods } from "../signin/methods.js";

/**
 * Public: no session needed (the app shows support contacts on sign-in trouble, and in Me). The social
 * numbers, the sign-in switches, the phone switch and the offered lanes come from the admin's config on each request, so an edit reaches the app
 * without a deploy.
 */
export async function configRoutes(app: FastifyInstance, opts: { config: PublicEnvConfig }) {
  app.get("/config", async (): Promise<PublicConfig> => {
    const [{ cornerPostMaxChars, yourPeopleDays }, methods, { enabled }, lanes] = await Promise.all([getSocialConfig(), signInMethods(), getPhoneConfig(), offeredLaneNames()]);
    return { ...opts.config, social: { cornerPostMaxChars, yourPeopleDays }, signInMethods: methods, phone: { enabled }, lanes };
  });
}
