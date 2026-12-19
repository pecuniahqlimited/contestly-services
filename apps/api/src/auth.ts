import fp from "fastify-plugin";
import type { FastifyRequest } from "fastify";
import { assertNotBanned, DEV_SIM_HEADER, NoCredentials, resolveUser, Unauthorized, type Session } from "@contestly/auth";
import { SIGN_UP_REQUIRED, TOO_MANY_GUESTS, MISSING_PERMISSION, type PaymentPermission } from "@contestly/shared";
import { SUPER_ADMIN_ONLY, hasAdminRole, isSuperAdmin } from "@contestly/shared/adminRoles";
import { limit } from "./redis.js";
import { noteSeen, noteSignals } from "./signals.js";
import { hasPermission } from "@contestly/payments";
import type { User } from "@contestly/db";

declare module "fastify" {
  interface FastifyRequest {
    auth?: Session;
    /** Why credentials sent with the request were refused (unauthorized, account_gone); thrown by require*(). */
    authRejected?: Unauthorized;
  }
}

/** How a request becomes a session. Throws Unauthorized when it carries none that's valid. */
export type SessionResolver = (req: FastifyRequest) => Promise<Session>;

/** A brand-new anonymous session becomes a guest row at most guestsPerIpPerHour times per client IP. */
const fromCredentials: SessionResolver = (req) =>
  resolveUser({
    authorization: req.headers.authorization, devUser: req.headers["x-dev-user"] as string | undefined, sim: req.headers[DEV_SIM_HEADER] === "1",
    beforeNewGuest: async () => { await limit("guest-create:ip", req.clientIp, req.server.limits.guestsPerIpPerHour, 3600, TOO_MANY_GUESTS); },
  });

export const authPlugin = fp<{ resolve?: SessionResolver }>(async (app, opts) => {
  const resolve = opts.resolve ?? fromCredentials;
  app.decorateRequest("auth", undefined);
  app.decorateRequest("authRejected", undefined);
  app.addHook("preHandler", async (req) => {
    // Public routes opt out by not calling require*(); we still try to resolve so /parties can personalise.
    try {
      req.auth = await resolve(req);
    } catch (e) {
      if (!(e instanceof Unauthorized)) throw e;
      req.authRejected = e;
    }
    await noteSignals(req);
    await noteSeen(req);
  });
});

const signUpRequired = () => Object.assign(new Error(SIGN_UP_REQUIRED), { statusCode: 403 });

/** Anyone with a session, guests included: onboarding, sign-in, free parties, Climb runs. */
export function requireSession(req: FastifyRequest): User {
  if (!req.auth) throw req.authRejected ?? new Unauthorized();
  assertNotBanned(req.auth.user);
  return req.auth.user;
}

/**
 * The session if there is one, or null when the request carries no credentials at all. Credentials that
 * were sent and refused (expired, a deleted account, banned) still fail: only "none" means sessionless.
 */
export function optionalSession(req: FastifyRequest): User | null {
  if (!req.auth && req.authRejected instanceof NoCredentials) return null;
  return requireSession(req);
}

/** A signed-up account. Guests are refused with sign_up_required (money, boards, profiles, hosting). */
export function requireUser(req: FastifyRequest): User {
  const user = requireSession(req);
  if (user.isGuest) throw signUpRequired();
  return user;
}

/**
 * The admin console: an account with either admin role (users.admin_role; a super admin gives it, and
 * SUPER_ADMIN_EMAILS makes super admins). With AUTH_MODE=dev, any x-dev-user also passes, so the sims and local
 * console work without sign-in.
 */
export function requireAdmin(req: FastifyRequest): User {
  const user = requireUser(req);
  if (hasAdminRole(user) || req.auth!.via === "dev") return user;
  throw Object.assign(new Error("admin_only"), { statusCode: 403 });
}

/**
 * Super admins only (roles, the Contestly team, Contestly's prize limits): admin_only for anyone without a role,
 * super_admin_only for an admin. Never passed by the dev header alone: DEV_ADMIN_HANDLES' first handle holds it.
 */
export function requireSuperAdmin(req: FastifyRequest): User {
  const user = requireAdmin(req);
  if (isSuperAdmin(user)) return user;
  throw Object.assign(new Error(SUPER_ADMIN_ONLY), { statusCode: 403 });
}

/**
 * An admin with a payment permission (granted per admin; dev sessions hold all of them). Checks the admin
 * role first, so a non-admin gets admin_only like every other /admin route.
 */
export async function requirePermission(req: FastifyRequest, permission: PaymentPermission): Promise<User> {
  const admin = requireAdmin(req);
  if (await holdsPermission(req, permission)) return admin;
  throw Object.assign(new Error(MISSING_PERMISSION), { statusCode: 403, details: { permission } });
}

/** Whether this admin's session holds a payments permission (dev sessions hold them all). Doesn't throw. */
export async function holdsPermission(req: FastifyRequest, permission: PaymentPermission): Promise<boolean> {
  const admin = requireAdmin(req);
  return req.auth!.via === "dev" || hasPermission(admin.id, permission);
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Reads a YYYY-MM-DD route param (a Climb day) and rejects anything else with a 400. */
export function dayParam(req: FastifyRequest, name = "day"): string {
  const v = (req.params as Record<string, string>)[name];
  if (!v || !DAY.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
    throw Object.assign(new Error(`invalid ${name}`), { statusCode: 400 });
  }
  return v;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Reads :id from the route and rejects anything that isn't a UUID with a 400 instead of a database error. */
export function uuidParam(req: FastifyRequest, name = "id"): string {
  const v = (req.params as Record<string, string>)[name];
  if (!v || !UUID.test(v)) throw Object.assign(new Error(`invalid ${name}`), { statusCode: 400 });
  return v;
}
