import { assertAuthConfig } from "@contestly/auth";
import { grantConfiguredSuperAdmins } from "@contestly/db";
import { QUEUE_PREFIX, startHeartbeat } from "@contestly/queue";
import { buildApp } from "./app.js";
import { assertPublicWebUrl } from "./publicWebUrl.js";
import { valkey } from "./redis.js";

// Refuses AUTH_MODE=dev in production, and production without its sign-in secrets or a real web address for links.
assertAuthConfig();
assertPublicWebUrl();

const app = await buildApp();
const superAdmins = await grantConfiguredSuperAdmins();
if (superAdmins) app.log.info(`made ${superAdmins} account(s) super admins from SUPER_ADMIN_EMAILS`);

const port = Number(process.env.API_PORT ?? 4000);
await app.listen({ port, host: "0.0.0.0" });
// GET /health/deep reads every process's heartbeat, this one's included.
startHeartbeat(valkey(), QUEUE_PREFIX, "api");
