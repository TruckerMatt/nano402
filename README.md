# Nano402

**Feeless HTTP 402 (`x402` v2) micro-paywall, prepaid API metering, live QR/WebSocket browser widget, and AI-agent client SDK for Nano (XNO).**

Runs natively on **Cloudflare Workers** (Hono + SQLite-backed Durable Objects) and **Express / Node.js**, with zero external crypto dependencies and full TypeScript support.

**Live Public Demo:** https://nano402-edge.betatestermatt.workers.dev (includes both **Live Mainnet** `0.0001 XNO` demos and a free **Simulated Sandbox** mode, plus a live x402 v2 Protocol Inspector, **[WebNano Web / Mobile Wallet](https://webnano-wallet.betatestermatt.workers.dev)**, and [WebNano v0.1.1](https://github.com/TruckerMatt/webnano/releases/tag/v0.1.1) extension downloads).

**Flagship App:** **[NanoPlace](https://nano-place.betatestermatt.workers.dev)** ([source](https://github.com/TruckerMatt/nano-place)) — a live `1000 × 1000` (1,000,000-pixel) feeless collaborative pixel canvas powered by Nano402, prepaid paint sessions, batch stamping (up to 25 px/TX), and Cloudflare SQLite Durable Objects + Hibernatable WebSockets.

---

## Why Nano (XNO)?

Traditional payment rails (~$0.30 + 2.9%) and gas-based blockchains make sub-cent API monetization uneconomical. **Nano** brings:

- **Zero transaction fees** — 100% of every micropayment reaches the merchant.
- **Sub-second finality** — verify and unlock HTTP requests inline with minimal latency.
- **30-decimal precision** (`1 XNO = 10³⁰ raw`) — enables both tiny prices and collision-resistant unique raw-level invoice amounts.
- **No accounts, API keys, or subscriptions** — built directly on the **x402 v2** HTTP `402 Payment Required` standard (`network: "nano:mainnet"`, `asset: "XNO"`).

---

## Architecture

```mermaid
flowchart LR
  C["Client / Browser / AI Agent"] -->|"1. GET /api/paid"| W["Edge Worker (Hono) / Express"]
  W -->|"2. 402 + PAYMENT-REQUIRED\n(stateless HMAC challenge,\nunique exact raw amount)"| C
  C -->|"3. Send exact raw XNO"| N["Nano Network\n(RPC / WebSocket)"]
  C -->|"4. Retry + PAYMENT-SIGNATURE\n(or Authorization: Bearer)"| W
  W -->|"5. Pre-RPC replay check\n& atomic redeem / debit"| DO["Nano402Ledger\n(Durable Object / Custom Store)"]
  W -->|"6. process / block_info\n(confirmed + recency)"| N
  W -->|"7. 200 OK + PAYMENT-RESPONSE"| C
```

---

## What You Can Build With It

- **AI Agent Tools & MCP Servers** — charge per tool call, web scrape, search, PDF parse, OCR, or inference request without onboarding or API keys.
- **Micro-Metered Developer APIs** — weather, geocoding, DNS/WHOIS, market data, RPC proxies, or dataset exports billed per request.
- **Content & Media Paywalls** — let readers unlock a single article, report, or download via a QR scan instead of a monthly subscription.
- **Anti-Spam / Economic Rate Limiting** — replace CAPTCHAs or let heavy callers bypass `429` limits by paying a fraction of a cent per request.
- **On-Demand Serverless Compute** — screenshots, PDF rendering, transcoding, sandboxed code runs, or account-free temporary storage.
- **Gaming, IoT & M2M** — pay-per-credit arcade games, Wi-Fi hotspots, sensor streams, or webhook relays.

---

## Features (v0.4)

- **Strict x402 v2 Header Codecs** (`src/x402.ts`): UTF-8 safe Base64 JSON codecs with full schema validation for `PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, and `PAYMENT-RESPONSE`.
- **Pure-TS RFC 7693 BLAKE2b & Nano Crypto** (`src/blake2b.ts`): Built-in BLAKE2b-40 address checksum validation (`nano_` and `xrb_` normalized) and canonical 176-byte state block hashing (`computeStateBlockHash`).
- **Mockable Nano RPC Client** (`src/rpc.ts`): `HttpNanoRpcClient` (timeouts, HTTP/JSON error handling, canonical 8-field block sanitization) and `MockNanoRpcClient` (deterministic offline testing).
- **Hardened Security Model**:
  - **Stateless HMAC-SHA256 challenges** (`src/challenge.ts`): domain-separated from session tokens; zero Durable Object / memory writes on unauthenticated `402` responses (mitigates storage/OOM DoS).
  - **Anti-front-running & collision resistance**: random unique raw offset (`1..10¹⁵` raw, `<= 10⁻¹⁵` XNO) verified with exact equality (`exactAmount: true`), so an amount cannot be guessed or shared by two payers. This is the only mode: the old 6-decimal `"wallet"` mode had 99 possible amounts and let one visitor claim another's payment. Selecting it now throws. **Wallets that round to 6 decimals cannot pay these invoices.**
  - **Block hashes are recomputed**: account, destination and amount come from the send block and the block before it, both checked against their hashes. A node's own `amount` and `link_as_account` claims are ignored.
  - **Several RPC nodes must agree**: with more than one URL in `NANO_RPC_URL`, at least 2 nodes must return and confirm the block (see [Trusting RPC nodes](#trusting-rpc-nodes)).
  - **2-step prepaid session top-up**: `POST /api/sessions/topup/intent` mints a signed intent with a unique exact raw amount before any funds are sent; `POST /api/sessions/topup` atomically claims the block and credits the session.
  - **Strict recency checks**: `strictTimestamp` defaults to `true`, rejecting missing, `"0"`, stale, and future `local_timestamp` values. When explicitly disabled (`strictTimestamp: false`), claimed block records are kept permanently (`blockTtlSeconds: null`) to prevent replay after TTL pruning.
  - **Pre-RPC replay protection**: derives block hash from the signed block first (`computeStateBlockHash`) and checks `ledger.isBlockClaimed()` *before* calling Nano RPC.
  - **Transactional Durable Object ledger** (`src/ledger-do.ts`): atomic `storage.transaction()` writes, single-use challenge/intent markers with clock-skew buffers, and `alarm()` pruning in pages of 128 keys that continue where the last run stopped.
  - **Signed Bearer sessions** (`src/session.ts`): strict base64url HMAC-SHA256 tokens with required `exp`, future-`iat` rejection, and RFC 9110 case-insensitive `Bearer` parsing.
  - **Upstream outage semantics**: Nano `RPC_ERROR` maps to HTTP `503 Service Unavailable` with `Retry-After: 5` (never `402`).
- **Browser QR + WebSocket Widget** (`src/widget.ts`, `src/ws-listener.ts`): Zero-dependency `uqr` SVG QR modal rendered safely via `data:image/svg+xml`, copy buttons for the address and the raw amount, a `nano:` wallet link, countdown timer, live WebSocket auto-detection (fail-closed `send`-only + destination filter, keepalive ping, exponential backoff reconnect), `Escape` cancel, terminal-error lock, and manual 64-char block hash fallback.
- **Client / AI-Agent SDK** (`src/client.ts`): `createNano402Fetch` / `Nano402Client` with a spend cap per payment (0.1 XNO unless `maxAmountXno` / `maxAmountRaw` is set), resubmission of the same proof instead of a second payment, renewal of expired session tokens, allowed-network filtering, origin-scoped Bearer auth, local `exp` pre-check + 2-step `/intent` before signing (prevents burning XNO on expired tokens), keyed single-flight top-up locks, `Request` header/body cloning, `ReadableStream` guards, and pluggable `NanoPaymentSigner`.

---

## Protocol Overview (x402 v2)

All three x402 v2 headers carry **Base64-encoded JSON**:

### `PAYMENT-REQUIRED` (Server → Client on HTTP `402`)

```json
{
  "x402Version": 2,
  "error": "PAYMENT_REQUIRED",
  "message": "Payment of 0.0001 XNO required to access /api/paid",
  "resource": {
    "url": "https://api.example.com/api/paid",
    "description": "Protected Nano402 x402 v2 demo endpoint",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "nano:mainnet",
      "asset": "XNO",
      "amount": "100000000000482917362819402",
      "payTo": "nano_1...",
      "maxTimeoutSeconds": 120,
      "extra": {
        "amountXno": "0.000100000000482917362819402",
        "challengeId": "<stateless-hmac-token-or-id>",
        "expiresAt": 1798503004,
        "exactAmount": true,
        "wsUrl": "wss://rpc.nano.to/ws"
      }
    }
  ]
}
```

### `PAYMENT-SIGNATURE` (Client → Server on retry)

```json
{
  "x402Version": 2,
  "accepted": { "...matching accepts[0] entry..." },
  "payload": {
    "block": { "...optional signed Nano state block..." },
    "hash": "<optional 64-char hex send block hash>",
    "challengeId": "<challengeId from accepted.extra>"
  },
  "resource": { "url": "https://api.example.com/api/paid" }
}
```

### `PAYMENT-RESPONSE` (Server → Client on HTTP `200`)

```json
{
  "success": true,
  "transaction": "<64-char uppercase block hash>",
  "network": "nano:mainnet",
  "payer": "nano_1..."
}
```

When authenticated via a prepaid Bearer session token, responses also include:
- `X-Nano402-Balance-Raw`: remaining session balance in raw after debit.

---

## Quickstart & Local Demo

```bash
git clone https://github.com/TruckerMatt/nano402.git
cd nano402
npm install
npm run dev   # creates .dev.vars with a random SESSION_SECRET, starts http://127.0.0.1:8787
```

- Open **`http://127.0.0.1:8787/demo`** to interactively test:
  - `GET /api/free`
  - `GET /api/paid` via `window.nano402Fetch` (QR + WebSocket + manual hash modal)
  - 2-step prepaid session top-up (`POST /api/sessions/topup/intent` → `POST /api/sessions/topup`), balance check, and metered calls
- In a second terminal, probe a live `402` challenge:
  ```bash
  npm run test:x402
  ```

### Built-In Demo Worker Endpoints

| Endpoint | Description |
| --- | --- |
| `GET /` | Service info and endpoint index |
| `GET /health` | Health check (`rpcMode`, `network`) |
| `GET /demo` | Interactive browser demo page |
| `GET /nano402-widget.js` | Self-contained bundled browser widget |
| `GET /api/qr?uri=nano:...` | Sandboxed SVG QR generator (merchant-locked, BLAKE2b checksum validated) |
| `GET /api/free` | Unprotected demo endpoint |
| `GET /api/paid` | Paywalled demo endpoint (`0.0001 XNO`) |
| `GET /api/sessions/topup` | Top-up metadata & discovery |
| `POST /api/sessions/topup/intent` | Create signed top-up intent with unique exact raw amount |
| `POST /api/sessions/topup` | Verify confirmed block + intent, credit balance, mint HMAC Bearer token |
| `GET /api/sessions/balance` | Check session balance using `Authorization: Bearer <token>` |
| `POST /api/sessions/renew` | Swap a valid or recently expired Bearer token for a fresh one |
| `GET /api/check-payment` | Tell the holder of a challenge which block paid it. Needs the challenge or intent token in the `X-Nano402-Challenge` header; `401` without it |

---

## Implementation Guides

### 1. Deploy the Cloudflare Worker

1. Update `MERCHANT_NANO_ADDRESS` in `wrangler.toml` with **your own** Nano address. Use a separate address for each service (see [Production Security Notes](#production-security-notes)).
2. Optionally uncomment `NANO_WS_URL` in `wrangler.toml` for live WebSocket confirmation detection in the browser modal.
3. Store your signing secret and deploy (`predeploy` automatically rebuilds the widget bundle):
   ```bash
   npx wrangler secret put SESSION_SECRET
   npm run deploy
   ```

> **Note:** `wrangler.toml` uses `new_sqlite_classes = ["Nano402Ledger"]`, which works on both Cloudflare Workers **Free** and **Paid** plans.

### 2. Hono Middleware (`nano402-middleware/hono`)

```ts
import { Hono } from "hono";
import { cors } from "hono/cors";
import { nano402, createNano402SessionRoutes } from "nano402-middleware";
export { Nano402Ledger } from "nano402-middleware";

const app = new Hono();

app.use(
  "*",
  cors({
    origin: "*",
    exposeHeaders: [
      "PAYMENT-REQUIRED",
      "PAYMENT-RESPONSE",
      "X-Nano402-Balance-Raw",
      "Retry-After",
    ],
    allowHeaders: ["Content-Type", "Authorization", "PAYMENT-SIGNATURE"],
  })
);

app.route("/api/sessions", createNano402SessionRoutes({ minTopupXno: "0.0001" }));

app.get(
  "/api/report",
  nano402({
    priceXno: "0.0005",
    maxTimeoutSeconds: 120,
    description: "Premium market report",
  }),
  (c) => c.json({ report: "..." })
);

export default app;
```

#### Key `Nano402Config` Options

| Option | Default | Description |
| --- | --- | --- |
| `priceXno` | *(required)* | Price per request as a positive XNO decimal string (up to 30 fractional digits) |
| `maxTimeoutSeconds` | `120` | Challenge expiration window |
| `requireConfirmed` | `true` | Require `confirmed === "true"` on the Nano ledger |
| `requireChallenge` | `true` | Require a valid signed or ledger-issued challenge |
| `uniqueInvoiceAmount` | `true` | Add unique `1..10¹⁵` raw offset and enforce exact match |
| `lateProofGraceSeconds` | `3600` | How long after expiry a payment that was made in time may still be handed in (signed challenges only) |
| `strictTimestamp` | `true` | Reject missing, `"0"`, stale, or future `local_timestamp` values |
| `maxBlockAgeSeconds` | `600` | Maximum allowed age of a send block's `local_timestamp` |
| `confirmTimeoutMs` | `3000` | Bounded confirmation polling timeout |
| `confirmPollIntervalMs` | `250` | Polling interval (floored at `50ms`, capped at `20` polls) |
| `network` | `"nano:mainnet"` | `"nano:mainnet" \| "nano:beta" \| "nano:test"` |
| `wsUrl` | `env.NANO_WS_URL` | Optional WebSocket URL advertised in `extra.wsUrl` |
| `sessionSecret` | `env.SESSION_SECRET` | HMAC-SHA256 secret for Bearer session tokens (and challenges fallback). At least 16 random characters |
| `audience` | `env.NANO402_AUDIENCE`, else the request's host | Name of this site. Challenges and top-up intents are only accepted by the site that issued them |
| `challengeSecret` | `env.CHALLENGE_SECRET` | Optional dedicated secret for stateless challenges |
| `rpcClient` / `ledger` | from `env` | Dependency-injection overrides for custom stores or tests |

#### When the paid handler fails

If the handler throws or answers with a `5xx`, the same `PAYMENT-SIGNATURE` may be sent again and runs the handler once more, up to 5 times and up to 7 days after the last failure. Only the original challenge on the original route can do this, and two attempts never run at once. A prepaid session gets its debit back instead.

Not covered: a process that dies while the handler runs (the payment stays used) and a streamed response that breaks after it has started. Custom `LedgerClient` stores need the optional `markRedemptionFailed` and `resumeRedemption` methods; without them a failed payment stays used.

### 3. Express / Node.js Adapter (`nano402-middleware/express`)

```ts
import express from "express";
import { expressNano402, expressNano402Sessions } from "nano402-middleware/express";

const app = express();
const shared = {
  payTo: "nano_1YOUR_MERCHANT_ADDRESS",
  rpcUrl: "https://rpc.nano.to,https://rainstorm.city/api",
  sessionSecret: process.env.SESSION_SECRET!,
  ledger: myPersistentLedger, // your LedgerClient; see the note below
};

// Optional prepaid sessions: /topup, /topup/intent, /renew and /balance
app.use("/api/sessions", expressNano402Sessions(shared));

app.get(
  "/api/report",
  expressNano402({
    ...shared,
    priceXno: "0.0005",
    wsUrl: "wss://rpc.nano.to/ws",
  }),
  (req, res) => {
    res.json({ report: "premium data" });
  }
);
```

> **Production note:** Without `ledger`, all Express routes of a process share one in-memory ledger, and a warning is logged. A restart then forgets prepaid balances and which payments were already used, so a recent payment could be redeemed again. Pass a `LedgerClient` backed by a database in production, and always when running several processes.
>
> Set `audience` to a fixed name for your site. The default is the `Host` header, which the caller chooses unless a proxy in front of the app checks it.
>
> Without `sessionSecret` or `challengeSecret`, challenges are signed with a random secret per process (in-memory ledger) or stored in your own ledger.

### 4. Browser Widget (Human Wallet Flow)

Drop the script tag onto any page and replace `fetch()` with `window.nano402Fetch()`:

```html
<script src="/nano402-widget.js"></script>
<script>
  // Optional fallback if server doesn't include extra.wsUrl:
  // window.NANO402_WS_URL = "wss://rpc.nano.to/ws";

  async function loadPremiumData() {
    const res = await window.nano402Fetch("/api/paid");
    const data = await res.json();
    console.log(data);
  }
</script>
```

On HTTP `402`, the widget opens a dark-mode modal with:
- Exact XNO amount derived directly from raw `accepted.amount`
- Scannable SVG QR code (`nano:<payTo>?amount=<raw>`)
- Copy buttons for the address and the exact raw amount, and a link that opens an installed wallet
- On `nano:beta` and `nano:test`: no QR code or wallet link, only a warning not to send real XNO
- Live countdown timer to challenge expiry & `Escape` key cancel
- Auto-submit when a matching `send` block confirms over WebSocket
- Manual 64-character block hash fallback input

The wallet must send the exact raw amount. Wallets that round to 6 decimals are not supported: their payment arrives, but is refused because the amount is wrong.

If you set `pollUrl`, the widget sends the challenge in the `X-Nano402-Challenge` header. On another origin, allow that header in CORS.

### 5. Client / AI-Agent SDK (`nano402-middleware/client`)

```ts
import {
  createNano402Fetch,
  createRpcWalletSigner,
} from "nano402-middleware/client";

const { client, fetch: paidFetch } = createNano402Fetch({
  signer: createRpcWalletSigner({
    rpcUrl: "http://127.0.0.1:7076",
    wallet: process.env.NANO_WALLET_ID!,
    sourceAccount: process.env.NANO_SOURCE_ACCOUNT!,
  }),
  // Hard cap per payment (note: leave headroom above priceXno/topupAmountXno
  // when uniqueInvoiceAmount is enabled, e.g. +0.000001 XNO).
  maxAmountXno: "0.001",
  // Optional: auto-fund a prepaid Bearer session on first 402 and reuse it.
  sessionTopup: {
    url: "https://your-worker.workers.dev/api/sessions/topup",
    topupAmountXno: "0.0005",
  },
  onPaymentSettled: (receipt, requirements) => {
    console.log("Settled:", receipt.transaction, requirements.amount);
  },
});

// Automatically tops up once (0.0005 XNO = 5 requests), then reuses the Bearer token.
const res = await paidFetch("https://your-worker.workers.dev/api/paid");
console.log(await res.json());
```

**Paying once.** After the wallet has paid, the client keeps the proof and sends it again when the connection drops or the server answers `5xx`, `429` or "not confirmed yet" (3 more times by default, `maxProofRetries`). If that is not enough, the next `fetch` of the same URL uses the kept proof before it pays again. `client.pendingPayments` lists open payments; save it and pass it back as the `pendingPayments` option to survive a restart.

| Error code | Meaning |
| --- | --- |
| `PAYMENT_PENDING` | Paid, but the server could not be reached. Repeat the request to use the same payment. |
| `PAYMENT_UNKNOWN` | The wallet did not answer clearly. Repeating the request asks it about the same payment. |
| `WALLET_UNREACHABLE` | The wallet refused the connection, so nothing was sent. |
| `INVOICE_EXPIRED` | The invoice had expired or was about to (15 seconds margin), so it was not paid. |
| `PAYMENT_REJECTED` | Paid, but the server refused the proof for good. The proof is in `error.details`. |
| `SESSION_RENEWAL_FAILED` | An expired session could not be renewed right now. The token is kept and nothing is paid. |
| `SPEND_LIMIT_EXCEEDED` | The price is above the cap. The default cap is 0.1 XNO per payment; `unsafeNoSpendLimit: true` removes it. |

**Expired invoices are never paid.** If the outcome of a payment is still unknown when its invoice expires, the client only asks the signer's optional `lookup()` whether it was made. If it was, the proof is used; if not, every call for that URL ends with `PAYMENT_UNKNOWN`. Check the wallet yourself, then call `client.dropPendingPayment(url, method)` to give the payment up and allow a new one. It returns what was dropped, including any proof. For a top-up, pass the top-up URL. `createRpcWalletSigner` looks at the last 200 entries of `account_history`.

**Redirects.** A request that carries a payment proof follows redirects only within the same origin. On a redirect to another site the call ends with `PAYMENT_PENDING` and the proof is kept. If another site asks for the payment to begin with, nothing is paid. Browsers hide where a redirect leads, so there a redirected proof is never followed.

You can also plug in any custom wallet or signing backend by implementing `NanoPaymentSigner`:

```ts
import type { NanoPaymentSigner } from "nano402-middleware/client";

const mySigner: NanoPaymentSigner = {
  async pay(requirements, resource) {
    // Sign/send requirements.amount raw to requirements.payTo
    // If it is unclear whether money moved, throw new Nano402Error("PAYMENT_UNKNOWN", ...).
    // pay() is then called again with the same requirements object and must not pay twice.
    return { hash: "<64-char block hash>" }; // or { block: signedStateBlock }
  },
  // Optional: find the payment made for these requirements, or null. Must not send anything.
  async lookup(requirements, resource) {
    return null;
  },
};
```

### 6. Prepaid Session API (2-Step Intent Flow)

```bash
# 1. Create a top-up intent (returns intentToken + unique exact amountRaw + nanoUri)
curl -X POST https://your-worker.workers.dev/api/sessions/topup/intent \
  -H "Content-Type: application/json" \
  -d '{"amountXno":"0.0003"}'

# 2. Send that exact amountRaw to payTo from your Nano wallet, then redeem:
curl -X POST https://your-worker.workers.dev/api/sessions/topup \
  -H "Content-Type: application/json" \
  -d '{"intentToken":"<intentToken>","hash":"<64-char-block-hash>"}'

# 3. Check balance:
curl https://your-worker.workers.dev/api/sessions/balance \
  -H "Authorization: Bearer <token>"

# 4. Call paywalled endpoints using the Bearer token:
curl https://your-worker.workers.dev/api/paid \
  -H "Authorization: Bearer <token>"
```

*(Pass an existing valid `Authorization: Bearer <token>` on Step 1 & Step 2 to add funds to the same session.)*

**Expired tokens.** A token lasts 24 hours by default (`sessionTtlSeconds`), the balance does not expire. `POST /api/sessions/renew` with the old token returns a new one for up to 30 days after expiry (`renewalGraceSeconds`). The signature is always checked. To block a session for good, call `ledger.revokeSession(sessionId)`: its tokens then neither pay nor renew. After the renewal window the balance is only reachable by a new token that you sign yourself with `signSessionToken`.

**Repeated top-ups.** Sending the same intent and hash again returns the credited session without crediting it twice, so a lost reply can be retried.

**Refunds from your own code.** `ledger.credit(sessionId, amountRaw, operationId?)` returns `{ balanceRaw, duplicate? }`. With an `operationId` the credit is applied once, however often you repeat the call, so a refund whose reply was lost is safe to retry. The id is remembered for 7 days; using it again for another session or amount throws. Without an id every call adds the amount. A custom `LedgerClient` that supports ids should set `idempotentCredit: true`; otherwise failed refunds are not repeated.

---

## Environment Variables (`wrangler.toml` / `.dev.vars` / Secrets)

| Variable | Required | Description |
| --- | --- | --- |
| `MERCHANT_NANO_ADDRESS` | Yes | Checksum-validated Nano address receiving payments |
| `NANO_RPC_URL` | Yes (live mode) | One Nano JSON-RPC endpoint, or several separated by commas |
| `NANO_RPC_MIN_AGREEMENT` | No | How many nodes must confirm a payment. Default `2` with several URLs, `1` with one |
| `NANO_RPC_MODE` | No (`"live"`) | Set `"mock"` for offline local testing with the shared mock RPC |
| `NANO_NETWORK` | No (`"nano:mainnet"`) | CAIP-2 Nano network (`nano:mainnet`, `nano:beta`, `nano:test`) |
| `NANO_WS_URL` | No | Optional WebSocket endpoint for live browser confirmations |
| `SESSION_SECRET` | For sessions & stateless challenges | Strong random secret (set via `.dev.vars` locally or `wrangler secret put SESSION_SECRET`) |
| `CHALLENGE_SECRET` | No | Optional separate secret for stateless x402 challenges |
| `NANO402_AUDIENCE` | No | Fixed name of this site (default: the request's host). Set it if the site is reached under several host names |

---

### Trusting RPC nodes

Block hashes prove who sent how much to whom, but not that the network accepted the block. `confirmed` and `local_timestamp` are still the word of the nodes you ask. With one URL you trust that node completely, so use your own. With several URLs:

- at least `NANO_RPC_MIN_AGREEMENT` nodes (default 2) must return and confirm the block. The check ends as soon as that many agree, so a slow node does not hold it up;
- the timestamp used is the oldest that this many nodes support: with 3 nodes and 2 needed, the second oldest. If only 2 of them answer and their timestamps differ by more than a minute, the payment waits for the third;
- a signed block is offered to all nodes at once, so a node that only claims to have it does not stop it;
- a single node can neither refuse a good payment nor approve a bad one, as long as enough others answer;
- `NANO_RPC_MIN_AGREEMENT=1` asks the nodes one after the other and trusts the first that answers;
- if fewer nodes answer, payments wait with `503` until they are back;
- list nodes run by different operators, otherwise the agreement proves little.

A payment whose previous block is a legacy (pre-2018, non-state) block is refused with `AMOUNT_UNVERIFIABLE`, because such a block does not prove a balance. Sending one more transaction from that account solves it.

---

## Package Exports

| Subpath | Entry |
| --- | --- |
| `nano402-middleware` | Full library re-export |
| `nano402-middleware/hono` | Hono / Cloudflare Workers middleware |
| `nano402-middleware/express` | Express / Node.js adapter |
| `nano402-middleware/sessions` | Prepaid session Hono routes |
| `nano402-middleware/client` | Client / AI-agent SDK & signers |
| `nano402-middleware/x402` | x402 v2 codecs, unit helpers & payment verifier |
| `nano402-middleware/rpc` | `HttpNanoRpcClient` & `MockNanoRpcClient` |
| `nano402-middleware/widget` | Browser widget & `renderPaymentQrSvg` |

---

## Development & Testing

```bash
npm run build         # build widget bundle (public/ + src/generated/) and library (dist/ + .d.ts)
npm run build:widget  # rebuild browser widget only
npm run build:lib     # rebuild ESM dist/ bundles and .d.ts declarations only
npm run typecheck     # strict TypeScript check (src/, scripts/, tests/)
npm test              # run Vitest suite
npm run check:worker  # rebuild widget + wrangler deploy --dry-run
```

## Project Structure

```text
src/
  blake2b.ts          Pure-TS RFC 7693 BLAKE2b, Nano Base32 & state block hash
  challenge.ts        Domain-separated stateless HMAC challenges & unique raw amounts
  client.ts           Client / AI-agent SDK (auto-pay, spend caps, single-flight top-up)
  demo-html.ts        Interactive /demo HTML page
  index.ts            Cloudflare Worker entry point (routes, CORS, /api/qr, /demo)
  ledger-do.ts        Durable Object ledger + LedgerClient + InMemoryLedgerClient
  lib.ts              Public library barrel export
  middleware.ts       Hono x402 v2 middleware
  rpc.ts              HttpNanoRpcClient & MockNanoRpcClient
  session.ts          HMAC-SHA256 Bearer session tokens
  sessions-routes.ts  2-step prepaid session top-up, renewal & balance routes
  settlement.ts       Payment settlement shared by the Hono and Express adapters
  widget.ts           QR + WebSocket browser payment modal
  ws-listener.ts      Hardened Nano WebSocket confirmation listener
  x402.ts             x402 v2 types, codecs, unit helpers & payment verification
  adapters/express.ts Express / Node.js adapter
scripts/
  build-lib.mjs       ESM library builder (esbuild)
  build-widget.mjs    Browser widget builder (public/ + src/generated/)
  init-dev-vars.mjs   Creates .dev.vars with a random secret for local development
  test-x402.ts        CLI script to inspect a live 402 challenge
tests/                Vitest suites
```

---

## Production Security Notes

- Always keep `requireChallenge: true`, `requireTopupIntent: true`, `uniqueInvoiceAmount: true`, and `strictTimestamp: true` enabled in production.
- **Use a separate Nano address for each service.** Each service only knows which payments it has used itself. Unique raw amounts stop a payment for one service from fitting an invoice of another, but a service on the same address with `uniqueInvoiceAmount: false` or `requireChallenge: false` would accept it.
- Nothing here limits the request rate. `/api/check-payment`, `/api/qr` and routes that verify a proof cause work or RPC calls per request; put rate limiting (such as a Cloudflare rate limiting rule) in front of them.
- **Set a fixed `audience`** (`NANO402_AUDIENCE`), such as `shop.example`, and a different one for each site. The default is the host name of the request, so it depends on how the site is reached.
- **Never share `SESSION_SECRET` or `CHALLENGE_SECRET` between two sites**, least of all with the same Nano address: each has its own ledger, so both could credit the same top-up. `audience` stops that as long as the two sites have different names, but a separate secret is the real protection. Bearer session tokens carry no site name.
- Example values, and secrets shorter than 16 characters, are refused. **If you have to replace such a secret when you update, all session tokens signed with it stop working**, also for renewal. The balances stay in the ledger, but customers cannot reach them. Turn off new top-ups first and let customers use up their balances. For balances that remain, give each owner a new token for the same session ID, made with `signSessionToken` and the new secret. Do that only for an ID you know from your own records or from a token that you checked against the old secret; anyone who could guess the old secret could also forge tokens with it.
- **Updating from 0.4.0 or older:** challenges issued before the update are only accepted until they expire, without the later grace hour, because the old release may already have forgotten which blocks it used.
- Use a strong random `SESSION_SECRET` (32+ bytes) stored as a Worker secret (`wrangler secret put SESSION_SECRET`).

## License

[MIT](LICENSE)
