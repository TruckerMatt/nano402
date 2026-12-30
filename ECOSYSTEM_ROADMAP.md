# Nano (XNO) Open-Source Ecosystem Roadmap

> A living blueprint for closing the biggest developer, infrastructure, cryptography, privacy, and UX gaps in the **Nano (XNO)** ecosystem—built on top of our shipped feeless micropayments foundation.

**Owner:** `TruckerMatt`  
**Last Updated:** 2026-12-30  
**Scope:** 11 shipped open-source projects (roadmap complete — Tier 1 Moonshots & Tier 2 High-Impact Tools)

---

## Shipped Foundation (Live & Published)

| Project | Status | Repository | Live Deployment | Role in Ecosystem |
| :--- | :--- | :--- | :--- | :--- |
| **Nano402** (`v0.4.0`) | ✅ Shipped | [TruckerMatt/nano402](https://github.com/TruckerMatt/nano402) | [nano402-edge.betatestermatt.workers.dev](https://nano402-edge.betatestermatt.workers.dev) | Feeless HTTP 402 (`x402` v2) micro-paywall middleware, prepaid API metering, QR/WS widget, AI-agent SDK, SQLite DO ledger |
| **WebNano** (`v0.1.1`) | ✅ Shipped | [TruckerMatt/webnano](https://github.com/TruckerMatt/webnano) | [webnano-wallet.betatestermatt.workers.dev](https://webnano-wallet.betatestermatt.workers.dev) · [v0.1.1 Releases (APK / Chrome / Firefox)](https://github.com/TruckerMatt/webnano/releases/tag/v0.1.1) | Alby-style spending wallet (`window.nano` extension, Web/Mobile PWA with client-side PoW, Capacitor Android APK with `nano:` deep links) |
| **NanoPlace** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-place](https://github.com/TruckerMatt/nano-place) | [nano-place.betatestermatt.workers.dev](https://nano-place.betatestermatt.workers.dev) | Flagship `1000 × 1000` (1M-pixel) feeless collaborative canvas demonstrating Nano402, batch stamping (≤25 px/TX), prepaid sessions, and Hibernatable WebSockets |
| **nano-devnet** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-devnet](https://github.com/TruckerMatt/nano-devnet) | `npx nano-devnet` *(local CLI & test lib)* | Anvil/Hardhat-style local Nano block-lattice simulator with real Ed25519/BLAKE2b verification, PoW, JSON-RPC, WebSockets, chaos testing, and built-in Explorer UI |
| **@nano402/mcp-gateway** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano402-mcp-gateway](https://github.com/TruckerMatt/nano402-mcp-gateway) | `npx @nano402/mcp-gateway` *(CLI & MCP server)* | Drop-in Nano402 paywall proxy for any stdio/HTTP MCP server + policy-capped AI agent spending wallet MCP server |
| **nano-merchant-sidecar** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-merchant-sidecar](https://github.com/TruckerMatt/nano-merchant-sidecar) | `npx nano-merchant-sidecar` *(CLI, daemon & hosted checkout)* | Lightweight HD sub-address invoicing, auto-receive, cold-storage sweeping, hosted checkout UI, and HMAC-signed webhooks |
| **nano-wallet-connect** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-wallet-connect](https://github.com/TruckerMatt/nano-wallet-connect) | `npx nano-nwc` *(spec, encrypted relay, wallet host & SDK)* | Open NWC-for-Nano spec (`nwc-nano://`), E2E encrypted relay (X25519 + HKDF-SHA256 + AES-256-GCM), atomic scoped spending policy engine, wallet host, and client SDK |
| **nano-zaps** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-zaps](https://github.com/TruckerMatt/nano-zaps) | `npx nano-zaps` *(NIP draft, verifier, OBS overlay & widget)* | Nostr × Nano Bridge: BIP-340 Schnorr `kind:9736`/`9737` zaps, replay-proof verifier, transparent XSS-safe OBS alert overlay, and WebNano creator embed widget |
| **nano-mesh** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-mesh](https://github.com/TruckerMatt/nano-mesh) | `npx nano-mesh` *(router & worker CLI)* | Self-sustaining `Nano402` decentralized GPU PoW & quorum-checked RPC mesh with verify-before-pay feeless worker payouts |
| **nano-frost** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-frost](https://github.com/TruckerMatt/nano-frost) | `npx nano-frost` *(SDK, CLI & blind relay)* | RFC 9591 FROST $t$-of-$n$ threshold signatures over Ed25519-BLAKE2b-512 with 2-round Pedersen DKG, burn-before-validate nonces, identifiable aborts, and X25519 encrypted ceremony relay |
| **nano-stealth** (`v0.1.0`) | ✅ Shipped | [TruckerMatt/nano-stealth](https://github.com/TruckerMatt/nano-stealth) | `npx nano-stealth` *(SDK, CLI & announcement relay)* | 100% non-custodial L1-compatible Reusable Stealth Payment Codes (`nano_stealth1...`, BIP-350 Bech32m) with Ed25519-BLAKE2b-512 ECDH, 1-byte view tags, watch-only scanning, and AES-256-GCM memos *(Chaumian eCash intentionally omitted)* |

---

## Ecosystem Architecture Map

```mermaid
flowchart TD
    subgraph Foundation["Shipped Foundation"]
        N402["Nano402 (x402 v2 Middleware & Ledger)"]
        WN["WebNano (Extension, PWA & Android APK)"]
        NP["NanoPlace (1000x1000 Live Canvas)"]
        N402 --> NP
        WN --> NP
    end

    subgraph Tier2["Tier 2: High-Impact Developer & Platform Tools"]
        DEV["5. npx nano-devnet (Local Block-Lattice Sim)"]
        MCP["6. @nano402/mcp-gateway (MCP Proxy & Agent Wallet)"]
        HD["7. HD-Invoice & Auto-Receive Merchant Sidecar"]
        ZAP["8. Nostr x Nano Bridge (Nano Zaps)"]
    end

    subgraph Tier1["Tier 1: Moonshots"]
        FROST["1. FROST t-of-n Threshold Signatures"]
        MESH["2. Nano402 GPU PoW & RPC Mesh"]
        NWC["3. Nano Wallet Connect (NWC for Nano)"]
        PRIV["4. Privacy Layer (Stealth Codes / Chaumian eCash)"]
    end

    DEV -->|"Accelerates testing for"| N402
    DEV -->|"Accelerates testing for"| HD
    DEV -->|"Accelerates testing for"| FROST
    DEV -->|"Accelerates testing for"| NWC

    N402 -->|"Pay-per-call billing"| MESH
    N402 -->|"Pay-per-tool billing"| MCP
    HD -->|"Collision-free sub-addresses"| N402
    HD -->|"Scales invoices for"| NP

    WN -->|"Client-side PoW / spending"| MESH
    WN -->|"QR pairing & allowances"| NWC
    WN -->|"Tip signing & browser UX"| ZAP
    NWC -->|"Scoped budgets for"| MCP
    NWC -->|"Streaming tips for"| ZAP
    WN -->|"Multi-party & stealth UX"| FROST
    WN -->|"Private transfers"| PRIV
```

---

## Tier 1 — Moonshots ("Pie-in-the-Sky")

### 1. FROST $t$-of-$n$ Threshold Signatures for Nano
- **Status:** `[x] Shipped` — [TruckerMatt/nano-frost](https://github.com/TruckerMatt/nano-frost)
- **Proposed Repo:** `TruckerMatt/nano-frost`
- **The Gap:** Because Nano intentionally omits native smart contracts, developers assume trustless escrow, $2$-of-$3$ multisig, and social recovery are impossible. Existing Nano multisig implementations are limited to brittle **$N$-of-$N$** schemes where losing a single key permanently locks all funds.
- **Technical Architecture:**
  - Nano signs state blocks with **Ed25519 + BLAKE2b-512** (instead of SHA-512).
  - Adapt **FROST (RFC 9591)** over Ed25519 by swapping the nonce/challenge hash domain to Nano's BLAKE2b-512 specification—producing a **completely standard 64-byte Nano signature**.
  - Core cryptography implemented in **Rust compiled to WASM** (for browser/edge/Node parity) with a typed TypeScript SDK.
  - Lightweight encrypted **ceremony relay** (WebSocket or WebRTC signaling with E2E encrypted payloads) coordinating Distributed Key Generation (DKG) and the 2-round threshold signing protocol without ever learning key shares.
- **Key Features & Unlocks:**
  - **Zero L1 protocol changes:** The Nano network cannot distinguish a $2$-of-$3$ or $3$-of-$5$ account from a normal single-key account.
  - **Trustless $2$-of-$3$ P2P Escrow:** Buyer + Seller + Arbiter with zero custody.
  - **$2$-of-$3$ Social Recovery Wallets:** Phone + Laptop + Trusted Friend—recover funds cleanly if a device is lost or compromised.
  - **Team / DAO Treasuries:** Browser-based multisig signing ceremonies with WebNano integration and verifiable audit logs.
- **Synergy With Existing Stack:** WebNano can serve as a mobile/desktop cosigner device; `npx nano-devnet` enables exhaustive automated DKG, signing, and adversarial test suites with zero mainnet risk.
- **Hardest Challenges & Security Requirements:**
  - Exact RFC 9591 compliance and BLAKE2b-512 domain-separation correctness (test vectors against reference `nano-node` verification).
  - Protecting against **nonce reuse** across signing rounds (catastrophic key-share recovery attack).
  - Robust participant abort handling, blame attribution for malicious shares, and strict E2E encryption of ceremony messages.
  - Mandatory independent cryptographic review / fuzzing before encouraging real mainnet balances.

---

### 2. Self-Sustaining `Nano402` Decentralized GPU PoW & RPC Mesh
- **Status:** `[x] Shipped` — [TruckerMatt/nano-mesh](https://github.com/TruckerMatt/nano-mesh)
- **Proposed Repo:** `TruckerMatt/nano-mesh`
- **The Gap:** Because Nano is feeless, infrastructure operators earn no native transaction fees. Public RPC nodes aggressively rate-limit shared IPs (`429`), public `work_generate` is disabled or paywalled nearly everywhere, and subsidized distributed pools like BoomPoW closed open registrations to prevent exploitation.
- **Technical Architecture:**
  - Open **Router / Gateway** exposing standard Nano JSON-RPC + `work_generate` endpoints protected by **`Nano402` (`x402` v2)** pay-per-call and prepaid session metering.
  - Lightweight **Worker Agent** (Docker / Rust / Node CLI) that anyone with a spare GPU or Nano node can run to register capacity, advertise latency/pricing, and accept jobs over persistent WebSockets.
  - **Verify-Before-Pay Settlement:** For `work_generate`, the router verifies returned nonces locally using fast `work_validate` (microseconds) before releasing an instant, feeless XNO payout to the worker's Nano address.
  - **Smart Routing & Reputation:** Health checks, consensus cross-checking for critical RPC queries (`block_info`, `account_history`) to detect lying nodes, and automatic failover across workers.
- **Key Features & Unlocks:**
  - Zero-signup, zero-subscription global Nano RPC & GPU PoW API paid directly in fractions of a cent (`0.00001 XNO` per nonce or prepaid batches).
  - Turns idle gaming GPUs and community nodes into self-sustaining revenue generators.
  - Drops directly into WebNano, NanoPlace, and Nano402 as an uncapped fallback backend.
- **Synergy With Existing Stack:** Directly monetized by **`Nano402`**, immediately solves the exact `429` and `work_generate` bottlenecks hit while building **`WebNano`** and **`NanoPlace`**.
- **Hardest Challenges & Security Requirements:**
  - Preventing sybil/spoofed RPC responses (cross-checking against multiple independent workers for balance/confirmation queries).
  - Protecting worker GPUs from unpaid spam (require pre-funded `Nano402` sessions or valid payment challenges before dispatching work).
  - Low-latency batch payouts / payout thresholds so worker accounts don't drown in tiny receive blocks.

---

### 3. Nano Wallet Connect ("NWC for Nano")
- **Status:** `[x] Shipped` — [TruckerMatt/nano-wallet-connect](https://github.com/TruckerMatt/nano-wallet-connect)
- **Proposed Repo:** `TruckerMatt/nano-wallet-connect` (spec + SDK + relay + WebNano integration)
- **The Gap:** Bitcoin Lightning + Nostr solved recurring subscriptions, streaming tips, and autonomous app allowances with **NWC (NIP-47)**—scan one QR code, grant a scoped spending budget (e.g., max `0.5 XNO/day`), and revoke in one tap. Nano has **no equivalent standard**, leaving apps stuck with manual popups per action or custodial prepaid balances.
- **Technical Architecture:**
  - Open **NWC-for-Nano specification** (`nwc-nano://` pairing URI containing relay URL, wallet pubkey, client ephemeral secret, and requested capabilities).
  - End-to-end encrypted JSON-RPC messaging over lightweight WebSocket relays (or existing Nostr relays using encrypted events).
  - Wallet-side **Policy Engine** (built directly into WebNano extension, PWA, and Android APK) enforcing per-connection rules:
    - Maximum amount per transaction (`maxPerTxRaw`)
    - Rolling budget caps (`daily` / `weekly` / `total`)
    - Allowed destination addresses (optional allowlist)
    - Expiration timestamp & instant 1-tap revocation
- **Key Features & Unlocks:**
  - **Push-based recurring subscriptions** with zero dark-pattern cancellation (revoke in your wallet to stop paying).
  - **Streaming money:** Pay `0.0001 XNO` every 10 seconds of a livestream, podcast, VPN session, or cloud GPU minute.
  - **Safe AI Agent Allowances:** Pair an AI assistant with a \$1/day WebNano budget—the agent never sees your seed phrase and cannot overspend.
- **Synergy With Existing Stack:** Natural evolution of **`WebNano`** (transforms it from a browser popup wallet into a universal remote-signing payment hub) and directly powers **`@nano402/mcp-gateway`** and **`Nano Zaps`**.
- **Hardest Challenges & Security Requirements:**
  - Strict replay protection (monotonically increasing nonces/IDs + short timestamps on every command).
  - Preventing policy bypass via parallel concurrent requests (atomic budget reservation inside the wallet before signing).
  - Reliable background execution on mobile/PWA and clean handling of offline wallet states.

---

### 4. Practical Privacy Layer for Nano (Stealth Payment Codes — Non-Custodial Only)
- **Status:** `[x] Shipped` — [TruckerMatt/nano-stealth](https://github.com/TruckerMatt/nano-stealth) *(Path A shipped; Path B Chaumian eCash intentionally omitted to keep the entire ecosystem 100% non-custodial)*
- **Proposed Repo:** `TruckerMatt/nano-stealth`
- **The Gap:** Previous privacy efforts (`CamoBanano` / `Camo Nano` and `Nanonymous`) are abandoned or inactive. Every public Nano address permanently exposes the owner's full balance and transaction graph on-chain.
- **Technical Architecture (Two Complementary Paths):**
  - **Path A — Reusable Stealth Payment Codes (`nano_stealth1...`) [L1 Compatible]:**
    - User publishes one static stealth code containing scan + spend public keys.
    - Sender performs **ECDH** with an ephemeral key to derive a fresh, unlinkable one-time `nano_...` destination address for every payment.
    - Sender posts a compact encrypted announcement tag (via lightweight relay or Nostr event); receiver's wallet scans hints, reconstructs the one-time private key, and spends/sweeps normally on standard Nano L1.
  - **Path B — Nano-Backed Chaumian eCash Mint (Cashu-style) [Off-Chain Bearer Privacy]:**
    - User deposits XNO into a mint and receives **blind-signed bearer tokens** (denominated in powers of 2 raw units).
    - Tokens transfer **privately, instantly, and even offline** (QR, NFC, text paste) with mathematical unlinkability between deposit and redemption.
    - Redeemable 1:1 back to any Nano address with zero network fees.
- **Key Features & Unlocks:**
  - Private merchant checkout, donations, and tip jars without publishing net worth.
  - Offline / air-gapped instant value transfer via Chaumian eCash tokens.
  - Practical upgrade path: ship Stealth Payment Codes first (zero custody), then explore federated Chaumian mints for stronger unlinkability and offline UX.
- **Synergy With Existing Stack:** Integrates seamlessly as an optional privacy tab/toggle in **`WebNano`** and as a payment method for **`Nano402`** paywalls.
- **Hardest Challenges & Security Requirements:**
  - *Stealth:* Protecting announcement metadata privacy, avoiding timing-correlation leaks when sweeping multiple one-time accounts simultaneously, and clear wallet backup semantics (seed + scan index).
  - *eCash:* Explicit trust-model documentation (single mint = custodial; mitigate via multi-mint federations and proof-of-reserves audits), double-spend prevention on token melts, and rock-solid blind signature verification.

---

## Tier 2 — High-Impact Developer & Platform Gaps

### 5. `npx nano-devnet` ("Anvil / Hardhat for Nano")
- **Status:** `[x] Shipped` — [TruckerMatt/nano-devnet](https://github.com/TruckerMatt/nano-devnet)
- **Proposed Repo:** `TruckerMatt/nano-devnet`
- **The Gap:** Ethereum devs have `anvil`—a single command that boots a fast local chain with funded test accounts and instant inspection. Nano devs must test against mainnet with real funds, run heavy Docker beta nodes, or build brittle mocks that miss real block-lattice edge cases.
- **Technical Architecture:**
  - Single-binary / zero-config Node CLI (`npx nano-devnet`) implementing an in-memory/SQLite Nano block-lattice engine.
  - **Real cryptography:** Validates Ed25519 signatures, canonical 176-byte BLAKE2b state-block hashes, Nano address checksums, previous-block linkage, balance arithmetic, and optional `work_validate`.
  - Exposes standard Nano **HTTP JSON-RPC** (`account_info`, `account_history`, `block_info`, `process`, `receivable`, `work_generate`, `work_validate`, etc.) and **WebSocket confirmation streams** (`wss://` / `ws://`).
  - Built-in **local web explorer & debugger UI** showing accounts, pending vs. confirmed blocks, simulated latency, and raw JSON payloads.
- **Key Features & Unlocks:**
  - Instant pre-funded genesis & deterministic test accounts (printed on startup like Hardhat/Anvil).
  - Configurable chaos testing: inject pending delays, confirmation timeouts, fork attempts, HTTP `429` rate limits, or RPC dropouts to harden production apps.
  - One-command CI integration for GitHub Actions.
- **Synergy With Existing Stack:** Directly speeds up and hardens testing across **`Nano402`**, **`WebNano`**, **`NanoPlace`**, **`FROST`**, **`NWC`**, and **`HD Merchant Sidecar`**.
- **Hardest Challenges & Security Requirements:**
  - Matching real `nano-node` RPC response shapes, string-typed numeric quirks, and error messages accurately (so code passing on `nano-devnet` works unchanged on mainnet).
  - Clearly scoping as a local development tool (default bind to `127.0.0.1` only, unmistakable `nano_devnet` / test genesis warning).

---

### 6. `@nano402/mcp-gateway` & AI Agent Wallet
- **Status:** `[x] Shipped` — [TruckerMatt/nano402-mcp-gateway](https://github.com/TruckerMatt/nano402-mcp-gateway)
- **Proposed Repo:** `TruckerMatt/nano402-mcp-gateway`
- **The Gap:** The AI agent economy is rapidly adopting **MCP (Model Context Protocol)** + **`x402`**, but nearly all tooling targets USDC on L2 chains that still require gas, wallets, and onboarding friction. There is no drop-in feeless Nano paywall proxy for MCP servers or safe pocket-change wallet MCP server for autonomous agents.
- **Technical Architecture:**
  - **Component A — Monetizing Proxy CLI:**
    - `npx nano402-mcp --upstream <cmd-or-url> --price 0.001 --pay-to nano_...`
    - Wraps any existing stdio or HTTP MCP server, advertises tool pricing metadata, and gates paid tool invocations behind `Nano402` (`x402` v2) challenges or prepaid sessions.
  - **Component B — Agent Spending Wallet MCP Server:**
    - Gives Claude, Cursor, Antigravity, or custom agent loops safe tools (`nano_balance`, `nano_pay_402`, `nano_send_capped`) backed by either a local low-balance spending seed or an **NWC-for-Nano** scoped allowance.
    - Hard policy guardrails: per-call cap, per-hour/day cap, domain allowlist/denylist, and human-in-the-loop approval above threshold.
- **Key Features & Unlocks:**
  - Monetize *any* existing MCP tool or REST API in 60 seconds with zero code changes.
  - Let autonomous agents pay fractions of a cent per search, scrape, OCR, or inference call with zero API keys or subscriptions.
- **Synergy With Existing Stack:** Directly wraps **`Nano402`** server middleware + client SDK (`src/client.ts`) and pairs naturally with **`NWC for Nano`** and **`WebNano`**.
- **Hardest Challenges & Security Requirements:**
  - Protecting against **prompt-injection drain attacks** (strict hard spend caps, destination allowlists, and never exposing raw seed phrases to LLM context).
  - Handling idempotency and retries cleanly when paid tool calls fail downstream.

---

### 7. Lightweight HD-Invoice & Auto-Receive Merchant Sidecar
- **Status:** `[x] Shipped` — [TruckerMatt/nano-merchant-sidecar](https://github.com/TruckerMatt/nano-merchant-sidecar)
- **Proposed Repo:** `TruckerMatt/nano-merchant-sidecar`
- **The Gap:** Nano's 2-step `send`/`receive` state machine is one of the top developer complaints on Reddit. Using a single merchant address forces **unique decimal/wallet-offset hacks** (like the removed `uniqueInvoiceMode: "wallet"`, whose 99 micro-steps collided and could be guessed). Meanwhile, full BTCPay Server requires hosting a heavy Docker VPS stack.
- **Technical Architecture:**
  - Tiny, self-hostable binary or Cloudflare Worker + Durable Object sidecar.
  - Deterministically derives a **unique HD sub-address (`m/44'/165'/index'`) per invoice** from a dedicated hot/watch seed—**zero amount collisions** and compatible with *every* Nano wallet (including Natrium's 6-decimal truncation).
  - Watches confirmations over WebSocket + periodic receivable reconciliation.
  - Automatically computes PoW (client-side WASM or **`Nano402` PoW Mesh**), signs `receive` blocks, and optionally **sweeps settled balances to a cold storage address** (`xpub`/static destination).
  - Emits **Stripe-style HMAC-signed webhooks** (`invoice.created`, `invoice.paid`, `invoice.expired`, `invoice.swept`) with exponential retry backoff.
- **Key Features & Unlocks:**
  - Unlimited concurrent invoices at exact clean round amounts (e.g., `0.005 XNO`, never `0.005037 XNO`).
  - Completely eliminates manual pending-block handling for merchant backends.
  - Simple drop-in upgrade for high-traffic `Nano402` APIs and `NanoPlace`.
- **Synergy With Existing Stack:** Would bring back 6-decimal wallets (unsupported since the 99-offset mode was removed) for **`Nano402`** and **`NanoPlace`** while remaining far lighter than BTCPay Server.
- **Hardest Challenges & Security Requirements:**
  - Securing hot-sweep keys (prefer separate watch-only invoice derivation when possible, or strict auto-sweep + minimal retained hot balance).
  - Handling underpayments, overpayments, and late payments cleanly with explicit invoice states and refund hooks.
  - Preventing webhook forgery (HMAC-SHA256 signatures + timestamp replay window + idempotency IDs).

---

### 8. Nostr × Nano Bridge ("Nano Zaps")
- **Status:** `[x] Shipped` — [TruckerMatt/nano-zaps](https://github.com/TruckerMatt/nano-zaps)
- **Proposed Repo:** `TruckerMatt/nano-zaps`
- **The Gap:** Nostr's social and livestreaming economy runs almost entirely on Lightning Zaps (NIP-57), where liquidity, channel management, and routing fees still introduce friction. Nano plugs cleanly into Nostr's value-for-value ethos with **\$0.00 fees** and base-layer sub-second settlement.
- **Technical Architecture:**
  - Publish an open **Nano Zaps NIP proposal** specifying Nano address discovery in Nostr profile metadata (`kind: 0`), zap request/receipt event tags (`amount` in raw/XNO, confirmed Nano block hash, optional memo), and verification rules.
  - **Verification Service / Client Library:** Verifies that the referenced Nano send block is confirmed on-chain, pays the recipient's published Nano address, and matches the zap receipt hash.
  - **Creator Tools:** Browser **OBS/livestream alert overlay** (`obs-widget`), static blog/podcast embed button, and **WebNano** 1-click "Zap with Nano" handler.
- **Key Features & Unlocks:**
  - Instant, feeless creator tips across Nostr notes, podcasts, and livestreams.
  - Optional automatic streaming tips powered by **NWC-for-Nano** allowances.
  - Public verifiable tip receipts on both Nostr relays and the Nano block lattice.
- **Synergy With Existing Stack:** Uses **`WebNano`** for 1-click desktop/mobile signing and **`NWC for Nano`** for continuous livestream/podcast tips.
- **Hardest Challenges & Security Requirements:**
  - Replay prevention (ensure a single Nano block hash cannot be claimed as multiple zap receipts across different posts).
  - Sanitizing untrusted zap notes/display names aggressively in OBS/browser overlays (zero XSS in streamer scenes).
  - Clear interoperability without breaking standard NIP-57 Lightning clients.

---

## Suggested Execution Order & Milestones

| Phase | Project | Why Now | Primary Deliverable |
| :--- | :--- | :--- | :--- |
| **Phase 1 — Dev Speed & Scale** | **5. `npx nano-devnet`** | Removes mainnet testing friction and accelerates every subsequent project | Local RPC + WS simulator, deterministic faucet, explorer UI, CI action |
| **Phase 2 — Instant Ecosystem Win** | **6. `@nano402/mcp-gateway`** | Rides the active MCP + `x402` AI agent wave using our already-shipped `Nano402` SDK | Drop-in MCP paywall CLI + capped AI agent wallet MCP server |
| **Phase 3 — Merchant Scaling** | **7. HD-Invoice & Auto-Receive Sidecar** | Supports 6-decimal wallets in `Nano402` & `NanoPlace` and removes pending-block pain | Standalone/Edge HD sub-address daemon + signed webhooks |
| **Phase 4 — Universal Wallet UX** | **3. Nano Wallet Connect (NWC)** | Unlocks subscriptions, streaming money, and safe AI budgets directly inside `WebNano` | Open spec, encrypted relay, policy engine inside `WebNano` |
| **Phase 5 — Creator Social Graph** | **8. Nostr × Nano Bridge ("Nano Zaps")** | Immediate showcase for `WebNano` + `NWC` with zero channel/fee friction | Open NIP draft, verification lib, OBS stream overlay, WebNano hook |
| **Phase 6 — Self-Sustaining Infra** | **2. `Nano402` GPU PoW & RPC Mesh** | Solves Nano's #1 sustainability problem (`429`s & dead public `work_generate`) using `Nano402` | Open router, GPU worker agent, verify-before-pay instant payouts |
| **Phase 7 — Flagship Crypto Moonshot** | **1. FROST $t$-of-$n$ Threshold Signatures** | Landmark first for Nano: trustless 2-of-3 escrow & social recovery with zero L1 changes | Rust/WASM RFC 9591 + BLAKE2b library, ceremony relay, browser demo |
| **Phase 8 — Privacy Frontier** | **4. Stealth Codes & Chaumian eCash** | Replaces abandoned `CamoBanano` with practical L1 stealth addresses and offline eCash | `nano_stealth1...` spec/wallet support + blind-signed eCash prototype |

---

## Guiding Principles Across Every Project

1. **Zero secrets, minimal trust:** Non-custodial wherever possible; explicit, honest trust models everywhere else (e.g., eCash mints).
2. **Independent security reviews before launch:** Every repo goes through multi-pass code/security review, strict CSP/XSS hygiene, and automated test coverage (mirroring `Nano402`, `WebNano`, and `NanoPlace`).
3. **Composable & standalone:** Clean MIT-licensed packages that any Nano developer can clone, run, and deploy in minutes without fragile monorepo coupling.
4. **Mainnet-realistic defaults:** Real `work_validate` checks, multi-RPC failover, Natrium-safe UX where applicable, and crisp developer documentation.
