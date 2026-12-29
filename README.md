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
- **Content & Media Paywalls** — let readers unlock a single article, report, or download via Nautilus/Nault QR scan instead of a monthly subscription.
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
  - **Anti-front-running & collision resistance**: random unique raw offset (`1..10¹⁵` raw, `<= 10⁻¹⁵` XNO) verified with exact equality (`exactAmount: true`), preventing WebSocket confirmation hijacking and multi-user widget collisions.
  - **2-step prepaid session top-up**: `POST /api/sessions/topup/intent` mints a signed intent with a unique exact raw amount before any funds are sent; `POST /api/sessions/topup` atomically claims the block and credits the session.
  - **Strict recency checks**: `strictTimestamp` defaults to `true`, rejecting missing, `"0"`, stale, and future `local_timestamp` values. When explicitly disabled (`strictTimestamp: false`), claimed block records are kept permanently (`blockTtlSeconds: null`) to prevent replay after TTL pruning.
  - **Pre-RPC replay protection**: derives block hash from the signed block first (`computeStateBlockHash`) and checks `ledger.isBlockClaimed()` *before* calling Nano RPC.
  - **Transactional Durable Object ledger** (`src/ledger-do.ts`): atomic `storage.transaction()` writes, single-use challenge/intent markers with clock-skew buffers, and `alarm()` pruning batched at Cloudflare's 128-key `storage.delete()` limit.
  - **Signed Bearer sessions** (`src/session.ts`): strict base64url HMAC-SHA256 tokens with required `exp`, future-`iat` rejection, and RFC 9110 case-insensitive `Bearer` parsing.
  - **Upstream outage semantics**: Nano `RPC_ERROR` maps to HTTP `503 Service Unavailable` with `Retry-After: 5` (never `402`).
- **Browser QR + WebSocket Widget** (`src/widget.ts`, `src/ws-listener.ts`): Zero-dependency `uqr` SVG QR modal rendered safely via `data:image/svg+xml`, copy-address button, Nautilus/Nault deep link, countdown timer, live WebSocket auto-detection (fail-closed `send`-only + destination filter, keepalive ping, exponential backoff reconnect), `Escape` cancel, terminal-error lock, and manual 64-char block hash fallback.
- **Client / AI-Agent SDK** (`src/client.ts`): `createNano402Fetch` / `Nano402Client` with spend-limit caps (`maxAmountXno` / `maxAmountRaw`), allowed-network filtering, origin-scoped Bearer auth, local `exp` pre-check + 2-step `/intent` before signing (prevents burning XNO on expired tokens), keyed single-flight top-up locks, `Request` header/body cloning, `ReadableStream` guards, and pluggable `NanoPaymentSigner`.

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
cp .dev.vars.example .dev.vars   # set a strong random SESSION_SECRET
npm run dev                      # starts local Worker at http://127.0.0.1:8787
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

---

## Implementation Guides

### 1. Deploy the Cloudflare Worker

1. Update `MERCHANT_NANO_ADDRESS` in `wrangler.toml` with **your own** Nano address.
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
| `strictTimestamp` | `true` | Reject missing, `"0"`, stale, or future `local_timestamp` values |
| `maxBlockAgeSeconds` | `600` | Maximum allowed age of a send block's `local_timestamp` |
| `confirmTimeoutMs` | `3000` | Bounded confirmation polling timeout |
| `confirmPollIntervalMs` | `250` | Polling interval (floored at `50ms`, capped at `20` polls) |
| `network` | `"nano:mainnet"` | `"nano:mainnet" \| "nano:beta" \| "nano:test"` |
| `wsUrl` | `env.NANO_WS_URL` | Optional WebSocket URL advertised in `extra.wsUrl` |
| `sessionSecret` | `env.SESSION_SECRET` | HMAC-SHA256 secret for Bearer session tokens (and challenges fallback) |
| `challengeSecret` | `env.CHALLENGE_SECRET` | Optional dedicated secret for stateless challenges |
| `rpcClient` / `ledger` | from `env` | Dependency-injection overrides for custom stores or tests |

### 3. Express / Node.js Adapter (`nano402-middleware/express`)

```ts
import express from "express";
import { expressNano402 } from "nano402-middleware/express";

const app = express();

app.get(
  "/api/report",
  expressNano402({
    payTo: "nano_1YOUR_MERCHANT_ADDRESS",
    priceXno: "0.0005",
    rpcUrl: "https://rpc.nano.to",
    sessionSecret: process.env.SESSION_SECRET,
    wsUrl: "wss://rpc.nano.to/ws",
  }),
  (req, res) => {
    res.json({ report: "premium data" });
  }
);
```

> **Production note:** By default, `expressNano402` uses `InMemoryLedgerClient` (single-process only). For multi-instance Node deployments, pass a custom `LedgerClient` backed by Redis/Postgres.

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
- Copy-address button & **Open in Nautilus / Nault** deep link
- Live countdown timer to challenge expiry & `Escape` key cancel
- Auto-submit when a matching `send` block confirms over WebSocket
- Manual 64-character block hash fallback input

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

You can also plug in any custom wallet or signing backend by implementing `NanoPaymentSigner`:

```ts
import type { NanoPaymentSigner } from "nano402-middleware/client";

const mySigner: NanoPaymentSigner = {
  async pay(requirements, resource) {
    // Sign/send requirements.amount raw to requirements.payTo
    return { hash: "<64-char block hash>" }; // or { block: signedStateBlock }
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

---

## Environment Variables (`wrangler.toml` / `.dev.vars` / Secrets)

| Variable | Required | Description |
| --- | --- | --- |
| `MERCHANT_NANO_ADDRESS` | Yes | Checksum-validated Nano address receiving payments |
| `NANO_RPC_URL` | Yes (live mode) | Nano JSON-RPC endpoint (e.g., `https://rpc.nano.to` or your own node) |
| `NANO_RPC_MODE` | No (`"live"`) | Set `"mock"` for offline local testing with the shared mock RPC |
| `NANO_NETWORK` | No (`"nano:mainnet"`) | CAIP-2 Nano network (`nano:mainnet`, `nano:beta`, `nano:test`) |
| `NANO_WS_URL` | No | Optional WebSocket endpoint for live browser confirmations |
| `SESSION_SECRET` | For sessions & stateless challenges | Strong random secret (set via `.dev.vars` locally or `wrangler secret put SESSION_SECRET`) |
| `CHALLENGE_SECRET` | No | Optional separate secret for stateless x402 challenges |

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
npm test              # run Vitest suite (61 tests across 11 files)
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
  sessions-routes.ts  2-step prepaid session top-up & balance routes
  widget.ts           QR + WebSocket browser payment modal
  ws-listener.ts      Hardened Nano WebSocket confirmation listener
  x402.ts             x402 v2 types, codecs, unit helpers & payment verification
  adapters/express.ts Express / Node.js adapter
scripts/
  build-lib.mjs       ESM library builder (esbuild)
  build-widget.mjs    Browser widget builder (public/ + src/generated/)
  test-x402.ts        CLI script to inspect a live 402 challenge
tests/                11 Vitest suites (61 tests)
```

---

## Production Security Notes

- Always keep `requireChallenge: true`, `requireTopupIntent: true`, `uniqueInvoiceAmount: true`, and `strictTimestamp: true` enabled in production.
- If multiple endpoints or services share the same `MERCHANT_NANO_ADDRESS`, keep those flags enabled across *all* of them so a payment meant for one endpoint cannot be raced into a lax sibling endpoint.
- Use a strong random `SESSION_SECRET` (32+ bytes) stored as a Worker secret (`wrangler secret put SESSION_SECRET`).

## License

[MIT](LICENSE)
