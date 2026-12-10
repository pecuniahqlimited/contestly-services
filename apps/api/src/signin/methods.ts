/**
 * Which of Google and Apple are switched on (app_config "sign_in", ADR 0018 §4). The email code is always on.
 * Read on every start, callback and exchange, so turning a method off takes effect at once, whatever the app shows.
 */
import { getSignInConfig } from "@contestly/db";
import { SIGN_IN_METHOD_OFF, type OAuthProvider, type SignInMethods } from "@contestly/shared";
import { httpError } from "../httpError.js";

export async function signInMethods(): Promise<SignInMethods> {
  const { google, apple } = await getSignInConfig();
  return { google, apple };
}

export const isMethodOn = async (provider: OAuthProvider) => (await signInMethods())[provider];

/** 403 `sign_in_method_off` unless the provider is switched on. */
export async function assertMethodOn(provider: OAuthProvider) {
  if (!(await isMethodOn(provider))) throw httpError(403, SIGN_IN_METHOD_OFF, { provider });
}
