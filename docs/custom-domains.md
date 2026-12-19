# Custom domain add-on — runbook

Status: **built, switched off, not launched.** Phase 0 (Cloudflare proof of concept) and the pilot have **not** been run.
Do not set `CUSTOM_DOMAINS_ENABLED=true` in production until the acceptance checklist below is signed off by the owner.

## What it does

A Professional subscriber, or an existing Standard subscriber with the separate monthly PayPal add-on, can show its ICSS website on one
subdomain of a domain it already owns (for example `www.theirbusiness.com` or `book.theirbusiness.com`). The plan covers connection, not the domain purchase. Customers without a domain must purchase one directly from their preferred registrar in their own account.

- Root domains (`theirbusiness.com`) are refused with a message suggesting `www.` or `book.`.
- The business keeps owning the domain. ICSS never buys, transfers or renews domains and never touches nameservers or email (MX/SPF/DKIM/DMARC) records.
- The `icssbookings.com/<slug>` link keeps working. Once a custom domain is live, canonical URLs, the sitemap, review links and shop tracking links use the custom domain.
- Dashboard, login, platform console and signup never run on a custom domain: `/admin` and `/platform` redirect to the ICSS domain.

## Pieces

| Area | Files |
|---|---|
| Config, flag, hostname rules | `server/services/customDomainConfig.js`, `server/services/customDomainHostname.js` |
| Schema (auto-migrates on boot) | `server/db/customDomainsSchema.js` — `tenant_addons`, `tenant_addon_events`, `tenant_domains`, `tenant_domain_events` |
| PayPal add-on billing | `server/services/customDomainBilling.js`, `server/services/paypalApi.js` |
| Webhook routing | `server/routes/v1/payments.js` — add-on events are handled **before** base billing and signup provisioning |
| Cloudflare hostname provisioning | `server/services/customDomainProvider.js` (Cloudflare for SaaS + a local mock) |
| Domain lifecycle and monitoring | `server/services/customDomainService.js`, `server/services/customDomainJobs.js` (every 15 min, only when the flag is on) |
| Request routing | `server/middleware/customHost.js`, `server/middleware/tenantResolver.js`, `server/routes/tenantSites.js` |
| Edge Worker | `infra/cloudflare/custom-domain-worker.js`, `infra/cloudflare/wrangler.toml.example` |
| Business owner page | `admin/custom-domain.html`, `admin/js/customDomain.js`, `admin/css/custom-domain.css` |
| Platform console | `frontend/src/pages/PlatformConsole/CustomDomains.jsx`, `server/routes/v1/platformCustomDomains.js` |
| Tests | `test/custom-domains.test.js` |

## How a request reaches a business site

```
visitor ── https://www.business.com ──▶ Cloudflare (SaaS zone, cert for www.business.com)
            Worker: strips X-ICSS-*, signs host + client IP with ORIGIN_SECRET
        ──▶ https://ORIGIN_HOST (Railway)
            customHost middleware: verify signature (±5 min) → exact hostname lookup →
            domain active + not suspended + business active + add-on covers today?
            yes → that business's site only        no → plain 404 (never another business, never the ICSS homepage)
```

`X-Forwarded-Host` is never trusted. Any request carrying `X-ICSS-*` headers that do not verify is refused with 403.

## Billing rules (in code)

| PayPal says | Add-on status | Site online? |
|---|---|---|
| Approved, no payment yet | `pending_payment` | No |
| Payment of exactly the configured USD amount | `active`, paid through the next billing date | Yes |
| Payment of any other amount or currency | stays pending, flagged **needs review** | No |
| Renewal failed / suspended | `past_due`, grace until now + `CUSTOM_DOMAIN_GRACE_DAYS` | Yes during grace, then no |
| Cancelled after paying | `cancelled` | Yes until paid-through date |
| Refunded / reversed | `refunded`, flagged for review | No |
| ICSS base plan inactive | site paused at once; add-on cancelled at PayPal within ~15 minutes if the base plan was cancelled, or after `CUSTOM_DOMAIN_GRACE_DAYS` if it expired or was suspended (when `CUSTOM_DOMAIN_AUTO_CANCEL_ON_BASE_END=true`) | No |

State always comes from a fresh PayPal API read (subscription + transactions), never from the webhook body, so out-of-order or
replayed webhooks cannot change anything on their own. A domain left offline for billing reasons for 30 days is released;
a released hostname is held for 30 days before another account can claim it.

### Policies waiting for owner approval

- 7-day grace after a failed payment (`CUSTOM_DOMAIN_GRACE_DAYS`).
- Automatically cancelling the add-on when the main ICSS plan ends (`CUSTOM_DOMAIN_AUTO_CANCEL_ON_BASE_END`).
- 30-day release and 30-day hold on released hostnames.
- The terms paragraph added to `public/terms.html` (section 6).

## Setup

### Phase 0 — Cloudflare proof of concept (owner's Cloudflare account; required before anything else)

1. Use a **separate zone** for customer sites (recommended, e.g. `icss-sites.com`) so the main website never runs through the Worker.
2. In that zone: **SSL/TLS → Custom Hostnames** → enable Cloudflare for SaaS.
3. Create a proxied DNS record for the CNAME target, e.g. `sites.icss-sites.com` (orange cloud), and set it as the **fallback origin**.
4. Give the Railway service a stable origin hostname (e.g. `origin.icssbookings.com`) and add it to Railway's custom domains.
5. Deploy the Worker: copy `infra/cloudflare/wrangler.toml.example` to `wrangler.toml`, set `ORIGIN_HOST`, `PLATFORM_HOSTS` and the zone, then
   `npx wrangler secret put ORIGIN_SECRET` (a new random value of at least 32 characters) and `npx wrangler deploy`.
6. Create an API token with **Zone → SSL and Certificates → Edit** for that zone only. Note the zone ID.
7. In staging, add one test hostname you own (for example `www.your-test-domain.com`), point it with a CNAME to the target, and confirm:
   the certificate is issued, the site loads over https, `/admin` redirects to ICSS, an unknown hostname gets the 404 page, and a
   request sent straight to the origin with made-up `X-ICSS-*` headers gets 403.

### PayPal

1. Create a **new** product and plan in PayPal (sandbox first, then live). Do not reuse the signup plan.
2. The plan must be: **USD, monthly, interval 1, no trial cycle, no setup fee**, at exactly the price in `PAYPAL_CUSTOM_DOMAIN_PRICE_USD`.
   Checkout refuses to start if the live plan differs in any of these.
3. It must belong to the same PayPal app/account as `PAYPAL_CLIENT_ID`/`PAYPAL_SECRET`.
4. The existing webhook (`/api/v1/payments/paypal/webhook`) must include: `BILLING.SUBSCRIPTION.CREATED`, `.ACTIVATED`, `.UPDATED`,
   `.CANCELLED`, `.SUSPENDED`, `.EXPIRED`, `.RE-ACTIVATED`, `.PAYMENT.FAILED`, `PAYMENT.SALE.COMPLETED`, `.REFUNDED`, `.REVERSED`, `.DENIED`, `.PENDING`.
5. Checkout is created **server-side** (Subscriptions API with `custom_id = cdom:<reference>`); the PayPal JavaScript button is not used,
   so the browser never chooses the plan or the amount.

### Railway variables (staging first)

| Variable | Value |
|---|---|
| `CUSTOM_DOMAINS_ENABLED` | `false` until launch approval |
| `PAYPAL_CUSTOM_DOMAIN_PLAN_ID` | `P-43P65598VN680510HNMSFS4A` (the add-on plan the owner created; never the signup plan or the US$56.66 all-in plan `P-86Y53729XW5825611NMSFJHI`) |
| `PAYPAL_CUSTOM_DOMAIN_PRICE_USD` | the add-on plan's exact price, e.g. `24.99` so it plus the US$31.67 main plan equals the US$56.66 all-in price (code default `25.34`). Checkout refuses to start if this differs from the live plan. |
| `CUSTOM_DOMAIN_PRICE_JMD` / `BASE_PLAN_PRICE_JMD` | display only (`4000` / `5000`) |
| `CUSTOM_DOMAIN_GRACE_DAYS` | `7` (pending approval) |
| `CUSTOM_DOMAIN_AUTO_CANCEL_ON_BASE_END` | `true` (pending approval) |
| `CUSTOM_DOMAIN_PROVIDER` | `cloudflare` |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ZONE_ID` | from Phase 0 step 6 |
| `CUSTOM_DOMAIN_CNAME_TARGET` | e.g. `sites.icss-sites.com` |
| `CUSTOM_DOMAIN_ORIGIN_SECRET` | same value as the Worker's `ORIGIN_SECRET` |
| `CUSTOM_DOMAIN_ORIGIN_HOST` | e.g. `origin.icssbookings.com` |
| `PAYPAL_ENV` or `PAYPAL_ENVIRONMENT` | `live` in production (either name works; unset means sandbox) |
| `PUBLIC_APP_URL` | `https://icssbookings.com` (already flagged missing in the startup log; return URLs and emails use it) |

Secrets live only in Railway and Wrangler. None are sent to the browser or returned by any API; the console shows only which settings are missing.

**Rotating the origin secret:** set `CUSTOM_DOMAIN_ORIGIN_SECRET_PREVIOUS` to the old value and `CUSTOM_DOMAIN_ORIGIN_SECRET` to the new one, redeploy,
update the Worker secret, then clear `_PREVIOUS`.

### Pilot

1. In staging, turn the flag on, grant one pilot business complimentary access from **Platform Console → Custom Domains** (1–90 days, reason required), connect its subdomain, verify.
2. Run a real sandbox PayPal checkout on a second business; check the webhook marks it active and the site comes online.
3. Simulate a failed payment and a cancellation in the PayPal sandbox; confirm grace and paid-through behaviour.
4. Only then repeat with live PayPal credentials and the owner's approval.

## Rollback

Set `CUSTOM_DOMAINS_ENABLED=false` and redeploy. Every custom domain immediately gets the 404 page, the owner page and console show "off",
background jobs stop registering, and checkout and connect return 404. The ICSS links are unaffected. The new tables can stay; nothing
else reads them. PayPal add-on subscriptions keep billing until cancelled: cancel them from the console (owner only, reason required) or in PayPal.

## Known limits

- One hostname per business; subdomains only (no apex). Apex support would need Cloudflare apex proxying or A-record origins.
- If the business's own DNS is on Cloudflare, their CNAME must be **DNS only** (grey cloud).
- A CAA record on the business's domain can block certificate issuance; the page explains how to allow the CA.
- The J$ figure is approximate: PayPal charges USD and the bank's exchange rate decides the J$ amount (disclosed at checkout and in the terms).
- Shop checkout, bookings and reviews work on the custom domain; login and the dashboard stay on `icssbookings.com` by design.

## Acceptance checklist (sign-off required before launch)

- [ ] Phase 0 PoC passed on the owner's Cloudflare account (steps 1–7 above)
- [ ] Sandbox PayPal plan created and validated by checkout (no trial, no setup fee, USD monthly, exact price)
- [ ] Sandbox checkout → webhook → active → domain live
- [ ] Sandbox failed payment → grace → offline after grace
- [ ] Sandbox cancellation keeps the site until the paid-through date
- [ ] Refund/reversal takes the site offline and flags review
- [ ] Wrong-amount payment never activates and flags review
- [ ] Unknown hostname, forged headers and another business's slug all refused
- [ ] Owner page tested on phone and desktop with Namecheap, GoDaddy and Cloudflare DNS
- [ ] Grace, auto-cancel, release and hold periods approved by the owner
- [ ] Terms paragraph approved
- [ ] Owner approval to launch in production

Automated checks run for this change: `npm test` (all suites, including 22 custom-domain tests), frontend lint (0 errors) and build,
and a local smoke test against Postgres with the mock provider (screenshots in `docs/custom-domains/`).
