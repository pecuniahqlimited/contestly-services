/**
 * Admin roles (decided 19 Dec 2026): the role list only, which GET /me's schema needs, so it's all the root (the app's
 * startup) carries. The helpers, refusal codes and the console's schemas are the `@contestly/shared/adminRoles` subpath.
 */
export const ADMIN_ROLES = ["admin", "super_admin"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];
