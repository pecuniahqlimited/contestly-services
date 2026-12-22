import type { FastifyInstance } from "fastify";
import { pushTestBodySchema } from "@contestly/shared/pushTest";
import { requireSuperAdmin } from "../auth.js";
import { sendPushTest } from "../pushTest.js";

export async function adminPushRoutes(app: FastifyInstance) {
  /** One test push to each of this person's devices, with what became of it per device. Super admins only, logged. */
  app.post("/admin/push/test", async (req) => sendPushTest(requireSuperAdmin(req), pushTestBodySchema.parse(req.body).userId));
}
