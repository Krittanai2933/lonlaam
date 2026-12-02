# @nampu/api

A single Worker (Hono) that serves the API, the `/p/:slug` SEO shell, `/media/*` from R2,
and the SPA static assets from `apps/web/dist`. The API contract lives in `packages/types`.

## Setup

```sh
pnpm install
npx wrangler d1 create nampu            # paste database_id into wrangler.jsonc
npx wrangler r2 bucket create nampu-media
pnpm --filter @nampu/api db:migrate:local
pnpm --filter @nampu/api dev            # wrangler dev --env dev (allows http:// LNURL)
pnpm --filter @nampu/api smoke          # e2e: mock wallet + mock relay + wrangler dev
pnpm --filter @nampu/api db:migrate:remote && pnpm --filter @nampu/api run deploy
```

After changing `src/db/schema.ts`, run `pnpm db:generate` to produce a new SQL file in `migrations/`.
After changing `wrangler.jsonc`, run `pnpm cf-typegen`.

## Auth (passwordless)

The first successful login creates the account (`creator.handle === null` → onboarding via `PATCH /api/me`
with `handle` + `displayName`; project routes return `403 onboarding_required` until then). Each login opens
a 90-day session (`sessions` table, one row per device, SHA-256 of the `np_…` bearer token).

- **Nostr** (NIP-07 extension / NIP-46 signer): `POST /api/auth/nostr/challenge` → sign a kind-22242 event with
  tags `["challenge", c]` and `["relay", <site origin>]` → `POST /api/auth/nostr { event }`. The server checks
  the NIP-01 id, the BIP-340 signature, ±10 min timestamp, the relay host = this site, and consumes the
  challenge atomically (single use, 5 min TTL).
- **LNURL-auth** (LUD-04): `POST /api/auth/lnurl` → `{ k1, lnurl, pollToken }`; the wallet calls
  `GET /api/auth/lnurl/callback?tag=login&k1&sig&key` (DER ECDSA over k1); the browser polls
  `GET /api/auth/lnurl/:k1` with `X-Poll-Token` until `status: ok`. The poll token binds the session to the
  browser that showed the QR, so a photographed QR can't be used to steal the session.
- `POST /api/auth/logout` revokes the current session.

Signature checks use `@noble/curves` (~0.7 ms warm, ~2 ms cold per verify). Behind a dev proxy, keep the
`Host` header (Vite `changeOrigin: false`) so the relay/LNURL origin matches what the browser sees.

## Owner endpoints

- `GET /api/projects/:id/stats?range=today|7d|30d|all&tz=<minutes>` — one indexed D1 aggregate: totals,
  anonymous count, previous-window comparison, 14 buckets.
- `GET /api/projects/:id/supporters?q=&filter=all|message|reward&cursor=&limit=` — `&format=csv` exports up to
  5000 rows (formula-injection safe), with the reward, contact and sent date.
- `PUT /api/projects/:id/supporters/:invoiceId/reward { sent }` — marks a paid supporter's reward sent (or not).
- `POST /api/projects/:id/images` — inline story images (same limits as the cover).

## Public endpoints (Discover)

- `GET /api/projects?category=&sort=trending|new|ending|funded&q=&limit=&cursor=` — no auth. Active projects not
  past `endsAt`, without story body, each with `weekSats` (paid in the last 7 days, correlated sum on the
  `(project_id, status, paid_at)` index). Offset cursor (base36, max 1000); `limit` 12 default / 48 max;
  `cache-control: public, max-age=30`. Registered before the owner `/api/projects/*` routes so it skips auth.
- `GET /api/p/:slug/leaderboard?limit=` — largest single payments (5 default / 20 max). Names are free text,
  so totals are not summed by name. `max-age=15`.

## Payment flow (non-custodial)

1. `POST /api/p/:slug/invoices` → Worker fetches the creator's LUD-16 `payRequest` (subrequest 1),
   then calls its callback with amount/comment (subrequest 2). If the callback returns a LUD-21 `verify`
   URL, that is how the payment is confirmed. Otherwise, if the address advertises `allowsNostr` and a
   `nostrPubkey` and `ZAP_SIGNER_KEY` is set, the callback is called again with a kind-9734 zap request
   signed by the platform, carrying the supporter's comment (subrequest 3). Anything else is refused.
2. The BOLT11 is decoded (amount, expiry, payment hash — no signature check) and must match the request.
   A zap invoice's description hash must equal sha256 of our zap request, or no receipt could be tied to it.
3. `ProjectRoom.trackInvoice()` (DO RPC) stores the invoice in the DO's SQLite and sets an alarm. Then the
   invoice row is inserted into D1 and returned to the payer.
4. The alarm checks due invoices: every 3s for the first 2 min → 10s → 30s → 60s, until expiry + 30s.
   LUD-21 invoices (≤ 25 per run) ask the `verify` URL. All due zap invoices share one relay query: one
   socket and one `REQ` per relay (`ZAP_RELAYS` plus the relays each wallet provider really publishes to,
   e.g. nos.lol, relay.primal.net and relay.snort.social for Wallet of Satoshi), closed at `EOSE`. nostr.wine and
   relay.damus.io refuse sockets from Workers (Cloudflare 403), so they are skipped. A kind-9735 receipt counts only when it is
   signed by the wallet's `nostrPubkey`, names the invoice's BOLT11, describes our zap request, and any
   `preimage` hashes to the payment hash. Rejected receipts, relays that fail, and zap invoices that expire
   without a receipt are logged (`zap:` prefix). When paid and `sha256(preimage) == payment_hash`, one D1
   batch marks the invoice paid and increments the project totals. The update is conditional on `status='pending'`, so it
   stays idempotent when retried. The event is then broadcast over WebSocket.
5. With nothing pending, the alarm is deleted and the DO hibernates. WebSocket `ping` → `pong` is handled
   by the runtime without waking it.

Money never passes through the platform. Wallets that can't confirm payments (neither LUD-21 nor zaps) are
rejected when the creator sets their address (`PATCH /api/me` probes by requesting a throwaway invoice).
Locally `scripts/mock-wallet.mjs` serves `zap@localhost:8790` (zaps, no `verify`), which publishes receipts
to `scripts/mock-relay.mjs` on :8792.

## Rewards

Up to 10 tiers per project in `projects.rewards` (JSON, like milestones; saved with `PATCH /api/projects/:id`).
Ids are short base36 strings made by the client. A supporter picks one with `rewardId` + `contact` on
`POST /api/p/:slug/invoices`: the amount must reach `minSats`, and a limited reward refuses new invoices once
paid plus unexpired pending ones reach `limit` (`409 reward_unavailable`; a few concurrent requests can
oversell). The invoice keeps the reward's title as it was, so editing or removing a reward never loses what a
supporter is owed. `contact` is owner-only: it never appears in public responses or the WebSocket broadcast,
which carry just `{ id, title }`. Paid invoices with a reward and no `reward_sent_at` are counted as
`allTime.rewardsToSend` in the stats. Reward text is translated with the rest of the project
(`projects.rewards_en`, by reward id); the creator's own English version can cover it too. When an invoice
with a reward is created, paid, or expires, the project's room broadcasts a `rewards` WebSocket message with
every reward's current `claimed` and `backers`, so open pages update their counts without reloading.
A supporter who cancels a pending invoice, or goes back to change its amount or reward, calls
`POST /api/invoices/:id/release`: the invoice drops its reward and contact, which frees the slot at once and
broadcasts the new counts. The Lightning invoice itself can't be withdrawn; if it is paid anyway, it counts as
support without a reward.

## Monthly sprinkle

Any logged-in account (no creator onboarding) can set a monthly amount (`PUT /api/monthly`). Each month
is one sprinkle with a random project count (`projectsMin`–`projectsMax`) and a random split
(`sprinkles.shares_msat`); the supporter can also leave a share for the platform (`tipPercent`).
Once the projects are paid, `SprinkleRoom` forwards that share from the platform wallet to
`PLATFORM_ADDRESS` (LNURL-pay, no LUD-21 needed; retried up to 5 times, then kept in the wallet).

1. Creating the plan charges the first month at once; after that the cron (`*/15 * * * *`, `runMonthly`)
   starts plans whose `next_charge_at` has passed, on the same day of each month (UTC).
2. `MonthlyRoom` (one DO per month) makes the sprinkle in one alarm run and pays its invoice in the
   next, from the supporter's own wallet over their NWC connection (`get_info` is checked when they
   save it; the string is AES-GCM sealed with `NWC_ENC_KEY`). `SprinkleRoom` then distributes as usual.
3. Revoked/unsupported connections go straight to `needs_payment`; other failures retry after 10 min,
   1 h and 6 h first. A `needs_payment` month is paid by hand (`POST /api/monthly/cycles/:id/pay` →
   a sprinkle invoice) within 14 days, else it becomes `missed`. One email goes out if the supporter
   verified an address.

Secrets: `NWC_ENC_KEY` (`openssl rand -hex 32`; without it every month is paid by hand, and never
rotate it once set) and `RESEND_API_KEY` (email, sender `EMAIL_FROM` on a domain verified in Resend).
Locally both point at fixed dev values; mail lands in the mock wallet (`GET :8790/email/last`), and
`curl localhost:8787/cdn-cgi/local/scheduled` runs the cron.

## Transparency (platform ledger)

One public ledger of what Lonlaam itself received and spent, not per project. Platform owners are the
creator ids in the `PLATFORM_OWNERS` var (comma-separated); `GET /api/me` returns `isPlatformOwner`.

- `GET /api/transparency`. Public. Visible entries (newest `occurredOn` first), `sprinkleShare` (monthly
  shares with `share_status = 'paid'`, summed live from `sprinkles`, never copied into the ledger) and
  `projects` (one per slug in the `TRANSPARENCY_PROJECTS` var, in its order: `slug`, `title`, `sats` and
  `supporters` summed live from that project's paid invoices; unknown slugs are left out) and
  `totals` in sats (`income`, `expense`, `balance`), with `sprinkleShare` and `projects` counted as income. A negative
  `balance` is what the owner paid out of pocket.
  `cache-control: public, max-age=15` for anonymous reads, `private, no-store` with a bearer token so an
  owner sees their edit on the next read.
- `POST /api/transparency/entries`, `PATCH /api/transparency/entries/:id`, `DELETE /api/transparency/entries/:id`.
  Owner only (401 without a session, 403 `forbidden` for other creators, 422 on bad input; `RL_WRITE`).
  `amount` is a positive integer in minor units: sats for `SAT`, satang for `THB`. `category` must belong to
  `direction` per `LEDGER_CATEGORIES` in `@nampu/types`. DELETE only sets `deleted_at` (repeatable, 204), so
  the history stays in D1.
- Every entry has `amountSats`, which the totals sum. A THB entry also stores `btcThbRate` (satang per BTC)
  and `amountSats = amount × 10^8 / btcThbRate`, rounded half up. Without a `btcThbRate` in the body the API
  takes the close of Bitkub's BTC_THB daily candle for `occurredOn` (UTC day; no API key). It fetches again
  only when `occurredOn` or the currency changes; an amount edit keeps the stored rate. If Bitkub fails or
  has no trades that day → `502 rate_unavailable` and the owner sends `btcThbRate` by hand.
  `GET /api/transparency/rates/:date` (owner only) returns that day's rate so the form can preview the sats.
  `--env dev` sets `BTC_THB_RATE_FIXED` (baht) so smoke/e2e never reach Bitkub.
- `POST /api/transparency/receipts`. Owner only. A receipt image, same body and limits as a project cover,
  stored under `receipts/` in R2. Send the returned `url` as the entry's `receiptUrl`. Receipts are public.

Locally, `node scripts/dev-owner.mjs [--persist-to <dir>]` seeds the account that `--env dev` lists in `PLATFORM_OWNERS`; smoke and e2e run it, then
log in with its fixed Nostr key.

## Free plan budget

| Limit | How it is kept |
|---|---|
| 10 ms CPU / request | No crypto beyond SHA-256 (WebCrypto); streaming HTMLRewriter; R2 uploads streamed; LNURL responses capped at 64 KiB |
| 50 subrequests | Invoice creation = 2 (3 for a zap wallet), address probe = 2 (3), alarm ≤ 25 verify calls + 1 per receipt relay (2 in production) |
| DO requests (100k/day) | Poll interval backs off with invoice age; ≤ 50 pending invoices per project; no alarm when idle |
| Bundle size | ~98 KiB gzip (hono, drizzle-orm, valibot, noble secp256k1); no `nodejs_compat` |
| Abuse | Workers Rate Limiting bindings per IP / per creator (see root README), 429 + `Retry-After` |

## Known gaps / next steps

- Rate limits are per Cloudflare location and eventually consistent (by design of the binding): they stop
  bursts and scripted abuse, not a distributed attacker. Expired challenges/sessions are swept on each new challenge.
- Project updates are not modelled yet.
