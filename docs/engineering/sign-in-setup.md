# Sign-in and email setup checklist

What has to exist outside this repo before sign-in works on staging and production (roadmap row 12).
The design is ADR 0006; the env variables are in `.env.example`. Secrets go in the secrets manager, never in `.env` on the box.

## Dev / staging Firebase project (new, e.g. `contestly-dev`)
- [ ] Authentication → Sign-in method: enable **Anonymous** and **Phone** (Blaze plan for SMS; add test numbers). Don't enable Google, Apple or Email/Password there: we run those ourselves.
- [ ] Add a **Web app** (its config goes to the app). Authorized domains: `localhost` and the staging web domain.
- [ ] Service account key → `FIREBASE_SERVICE_ACCOUNT_JSON` (one line); set `FIREBASE_PROJECT_ID`; unset `FIREBASE_AUTH_EMULATOR_HOST`.

## Live Contestly Firebase project (sign-in: contestly-85a7e)
- [ ] Enable **Anonymous**, and **Phone** with an SMS region policy that allows Nigeria.
- [ ] Authorized domains: add `play.contestlyapp.com` (web SDK and the phone check's reCAPTCHA).
- [ ] Add a new **Web app** entry.
- [ ] A dedicated service account with **Firebase Authentication Admin** and **Service Account Token Creator**; its key is a secret.
- [ ] Don't change: the account-linking setting, the Identity Platform upgrade or anonymous auto-delete, Cloud Messaging / APNs, existing apps, blocking functions.
- [ ] Firebase **App Check** for the web app (row 12) once the build is on the real domain.

## Push Firebase project (the store shell's: contest-app-6aeb3)

The store apps' device tokens belong to this project, not the sign-in one; a push sent through any other project is refused for every device.

- [ ] A dedicated service account with **Firebase Cloud Messaging API Admin** → `PUSH_FIREBASE_SERVICE_ACCOUNT_JSON` (one line); `PUSH_FIREBASE_PROJECT_ID=contest-app-6aeb3`; `PUSH_PROVIDER=fcm` (the worker won't start in production without it).
- [ ] The worker's log at start-up says "credentials OK"; then a super admin's **Send test push** on their own page in the console reaches their phone.
- [ ] Don't change: Cloud Messaging / APNs and the existing apps.

## Google sign-in (for later)

Not needed at launch: sign-in is the email code only, and Google and Apple are switched off in the admin console (Sign-in methods, `GET/PUT /admin/sign-in-methods`; ADR 0018 §4). Do this section and the next only before switching them on, and turn Google on only together with Apple (App Store rule 4.8): the API refuses Google alone.

- [ ] Google Cloud: OAuth consent screen (scopes `openid email`); OAuth client of type Web application with redirect URI `https://<api-domain>/auth/oauth/google/callback`.
- [ ] `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`.

## Sign in with Apple (team 9J8XA5L83J; for later)

Not needed at launch (see Google above).

- [ ] App ID `com.contestlyapp.contestly` has the Sign in with Apple capability.
- [ ] A **Services ID** with the API's domain and return URL `https://<api-domain>/auth/oauth/apple/callback` (Apple needs public HTTPS, so staging needs a real domain).
- [ ] A Sign in with Apple **key** (.p8).
- [ ] `APPLE_SERVICES_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`.

## Email (ZeptoMail primary, Brevo backup)
- [ ] Choose the sender, e.g. `codes@contestlyapp.com` → `EMAIL_FROM_ADDRESS`.
- [ ] ZeptoMail: add the domain to a Mail Agent; publish the DKIM TXT and the bounce CNAME it shows; `ZEPTOMAIL_TOKEN`.
- [ ] Brevo: Senders & Domains → add the domain; publish its verification and DKIM records; `BREVO_API_KEY`. Brevo can block API calls from unknown IPs: add the droplet's IP or turn that off.
- [ ] DNS: **one** SPF record with both providers' includes exactly as their consoles show them; DMARC starting at `v=DMARC1; p=none`.
- [ ] Unset `EMAIL_TRANSPORT` (Mailpit is dev only; it's refused in production).

## Apple's Private Email Relay (before cutover, needed at launch)
Imported Apple users who hid their email have a `@privaterelay.appleid.com` address, and the relay drops mail from senders it doesn't know, so their sign-in codes never arrive without this (ADR 0018 §4).
- [ ] In the **Pecunia** Apple Developer account: Certificates, Identifiers & Profiles → Services → Sign in with Apple for Email Communication → register the ZeptoMail and Brevo sending addresses (`EMAIL_FROM_ADDRESS`) and their domain.
- [ ] Publish the SPF the relay checks (the single SPF record above already covers both providers), then send a test code to a relay address from each provider (switch the primary in the admin Email page).

## API environment
- [ ] `EMAIL_CODE_SECRET`, `PHONE_HASH_SECRET`: 32+ random bytes each. **`PHONE_HASH_SECRET` never changes** (contact matching depends on it).
- [ ] `SUPER_ADMIN_EMAILS` (your address: a super admin at start-up, who gives everyone else a role in the console), `API_PUBLIC_URL`, `AUTH_RETURN_URLS=contestly://auth,https://play.contestlyapp.com/auth`, `TRUSTED_PROXY_IPS` (Caddy's address as the API sees it; then CF-Connecting-IP is trusted only through Caddy from Cloudflare), `AUTH_MODE=firebase`, `NODE_ENV=production`.
- [ ] `WEB_ORIGIN` lists the web app's origins, the admin console's included.
- [ ] The admin console signs in like the app: add its `/auth` page to `AUTH_RETURN_URLS`, and its domain to the Firebase Authorized domains. Super admins come from `SUPER_ADMIN_EMAILS`; every other admin is given a role in the console (Admins) by a super admin.

## Deep links
- [ ] Android app links already include `/auth`. iOS: add `/auth` to the `apple-app-site-association` the web app serves (no store release needed).
