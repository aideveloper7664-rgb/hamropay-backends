# Hamro Pay — Backend

Node.js 18+ / Express 5 / Supabase (Postgres). Customer payments go **directly to the merchant's own UPI account**
(FamPay / Paytm / Amazon Pay). Hamro Pay earns from **plans** and **Hamro Credits** (commission is deducted from credits).

## Run
```bash
npm install
cp .env.example .env     # fill the values (names below)
npm start                # node src/index.js
npm test                 # node:test, in-memory fake database, no network needed
```

## Environment variables (names only — never commit real values)
`SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `JWT_SECRET`, `ENCRYPTION_KEY` (32+ chars), `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `FRONTEND_URL`,
Gmail: `GMAIL_USER_EMAIL`, `GMAIL_APP_PASSWORD` (or `GMAIL_REFRESH_TOKEN`), mail provider: `MAIL_PROVIDER`, `BREVO_API_KEY` / `RESEND_API_KEY`, `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME`,
optional: `PORT`, `MAINTENANCE_MODE`, `MAX_ORDER_AMOUNT`, `HAMRO_API_KEY`, `PAYTM_API_BASE`. Rotate every secret if a `.env` was ever shared.

## Database migrations (Supabase → SQL Editor, run in order)
1. `migrations/001_plans_and_billing.sql` — plan overrides, billing orders, multi-month plans
2. `migrations/002_optional_cleanup.sql` — optional (old Hamro Cash cleanup)
3. `migrations/003_links_settings_store.sql` — link redirect/usage limit, `platform_settings`
4. `migrations/004_checkout_customization.sql` — layout / pattern / button / title / success message / support
5. `migrations/005_checkout_template.sql` — **20 pay page templates (free for every plan)**, column `merchants.checkout_template`

Until a migration is run, the related feature answers `503 MIGRATION_NEEDED` (or falls back to defaults) instead of crashing.

## Admin-editable settings (no code change)
Admin login → JWT → send as `Authorization: Bearer <token>`.
| Endpoint | Purpose |
|---|---|
| `GET /admin/plans`, `PUT /admin/plans/:name`, `DELETE /admin/plans/:name` | plan price, limits, features (incl. `store_orders_per_month`, `store_custom`) |
| `GET /admin/settings` | list settings with default / current value |
| `PUT /admin/settings/:key` `{"value": 18}` | change a setting. Keys: `referral_cashback_percent` (0–100, default 18), `referral_signup_bonus` (₹, default 0) |
| `DELETE /admin/settings/:key` | back to default |
All changes are audited. Values are cached ≤ 20 s (settings) / 60 s (plans).

## Main API groups
`/auth` · `/order` · `/wallet` & `/api/wallet` (credits, bonus, payments) · `/api/payment-link` (links) · `/api/store` (shop, products, customize, public checkout)
· `/api/developer` (API key, orders, webhooks, **`/routing` — choose the active payment account**) · `/api/cashier` · `/api/credits` · `/api/billing` (buy plans/credits by UPI)
· `/api/plans` · `/api/promo` · `/api/referral` · `/admin/*`. Developer docs: `GET /docs`.

## Security notes
Money changes use compare-and-set updates (no double spend); amounts are strictly validated; public routes are rate limited per IP;
wrong-UTR guesses are limited per checkout; webhooks are SSRF-checked and signed (`X-HamroPay-Signature`, HMAC-SHA256 of the raw body with the merchant API key);
Gmail IMAP uses strict TLS; security headers and a non-leaking error handler are on. Rate limits are in memory → per server instance.
