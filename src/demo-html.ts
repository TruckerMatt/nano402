import { SANDBOX_ACCOUNT, SANDBOX_OPEN_BLOCK_HASH } from "./sandbox-rpc";

export interface DemoHtmlOptions {
  merchantAddress?: string;
  merchantPubKeyHex?: string;
  network?: string;
  priceXno?: string;
  wsUrl?: string;
}

const DEFAULT_MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";

const WEBNANO_RELEASE_URL =
  "https://github.com/TruckerMatt/webnano/releases/tag/v0.1.1";
const WEBNANO_CHROME_ZIP =
  "https://github.com/TruckerMatt/webnano/releases/download/v0.1.1/webnano-v0.1.1-chrome.zip";
const WEBNANO_FIREFOX_ZIP =
  "https://github.com/TruckerMatt/webnano/releases/download/v0.1.1/webnano-v0.1.1-firefox.zip";
const WEBNANO_ANDROID_APK =
  "https://github.com/TruckerMatt/webnano/releases/download/v0.1.1/webnano-v0.1.1-android.apk";
const WEBNANO_WEB_WALLET_URL = "https://webnano-wallet.betatestermatt.workers.dev";
const NANO402_REPO_URL = "https://github.com/TruckerMatt/nano402";
const WEBNANO_REPO_URL = "https://github.com/TruckerMatt/webnano";

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderDemoHtml(opts: DemoHtmlOptions = {}): string {
  const merchantAddress = opts.merchantAddress || DEFAULT_MERCHANT;
  const priceXno = opts.priceXno || "0.0001";
  const config = {
    merchantAddress,
    merchantPubKeyHex: opts.merchantPubKeyHex || "",
    sandboxAccount: SANDBOX_ACCOUNT,
    sandboxPrevious: SANDBOX_OPEN_BLOCK_HASH,
    network: opts.network || "nano:mainnet",
    priceXno,
    wsUrl: opts.wsUrl || "",
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Nano402 &amp; WebNano — Live Feeless Micropayments Demo</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #020617;
      --surface: #0f172a;
      --surface-2: #0b1120;
      --border: #1e293b;
      --border-strong: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --dim: #64748b;
      --blue: #209ce9;
      --sky: #38bdf8;
      --green: #10b981;
      --green-dark: #022c22;
      --amber: #f59e0b;
      --rose: #fb7185;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 16px 56px;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background:
        radial-gradient(900px 420px at 15% -10%, rgba(32, 156, 233, 0.16), transparent 60%),
        radial-gradient(700px 360px at 85% -5%, rgba(16, 185, 129, 0.12), transparent 60%),
        var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    main { max-width: 980px; margin: 0 auto; }
    a { color: var(--sky); text-decoration: none; }
    a:hover { text-decoration: underline; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.9em;
      background: rgba(15, 23, 42, 0.9);
      padding: 1px 5px;
      border-radius: 5px;
      border: 1px solid var(--border);
      color: #bae6fd;
    }
    header {
      display: flex;
      flex-direction: column;
      gap: 14px;
      margin-bottom: 20px;
    }
    .top-bar {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand { display: flex; flex-direction: column; gap: 4px; }
    .brand h1 {
      margin: 0;
      font-size: 28px;
      letter-spacing: -0.02em;
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .badge {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(56, 189, 248, 0.15);
      border: 1px solid rgba(56, 189, 248, 0.35);
      color: var(--sky);
    }
    .badge.green {
      background: rgba(16, 185, 129, 0.15);
      border-color: rgba(16, 185, 129, 0.4);
      color: #6ee7b7;
    }
    .badge.amber {
      background: rgba(245, 158, 11, 0.15);
      border-color: rgba(245, 158, 11, 0.4);
      color: #fcd34d;
    }
    .subtitle { margin: 0; color: var(--muted); font-size: 14px; max-width: 640px; }
    .repo-links { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; font-size: 13px; }
    .repo-links a {
      padding: 6px 10px;
      border-radius: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      font-weight: 500;
    }
    .repo-links a:hover { border-color: var(--border-strong); text-decoration: none; }
    .merchant-pill {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 12px;
      font-size: 12px;
      color: var(--muted);
    }
    .merchant-pill .addr {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: #e2e8f0;
      word-break: break-all;
      font-size: 11px;
    }
    .mode-switch {
      display: inline-flex;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      padding: 4px;
      gap: 4px;
      flex-wrap: wrap;
    }
    .mode-btn {
      padding: 9px 14px;
      border-radius: 8px;
      border: none;
      background: transparent;
      color: var(--muted);
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    .mode-btn.active-live {
      background: var(--blue);
      color: #fff;
    }
    .mode-btn.active-sandbox {
      background: var(--amber);
      color: #1c1200;
    }
    .mode-banner {
      margin-top: 8px;
      padding: 10px 14px;
      border-radius: 10px;
      font-size: 13px;
      border: 1px solid rgba(56, 189, 248, 0.35);
      background: rgba(15, 23, 42, 0.85);
      color: #e2e8f0;
    }
    .mode-banner.sandbox {
      border-color: rgba(245, 158, 11, 0.45);
      background: rgba(120, 53, 15, 0.2);
      color: #fde68a;
    }
    .banner-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px 18px;
      margin-bottom: 18px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }
    .banner-card.connected {
      border-color: rgba(16, 185, 129, 0.45);
      background: rgba(6, 78, 59, 0.16);
    }
    .banner-info h3 { margin: 0 0 4px; font-size: 15px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .banner-info p { margin: 0; font-size: 12.5px; color: var(--muted); }
    .banner-steps { margin: 8px 0 0; padding-left: 18px; font-size: 12px; color: var(--muted); }
    .banner-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .grid {
      display: grid;
      gap: 16px;
      grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
      margin-bottom: 16px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card.full { grid-column: 1 / -1; }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
    .card h2 { margin: 0; font-size: 17px; }
    .card p.desc { margin: 0; color: var(--muted); font-size: 13px; }
    .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    button, .btn-link {
      padding: 8px 13px;
      border-radius: 8px;
      border: none;
      background: var(--blue);
      color: #fff;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      text-decoration: none;
    }
    button:hover, .btn-link:hover { filter: brightness(1.08); text-decoration: none; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    button.green { background: var(--green); color: var(--green-dark); }
    button.amber { background: var(--amber); color: #1c1200; }
    button.secondary, .btn-link.secondary {
      background: #1e293b;
      border: 1px solid var(--border-strong);
      color: #e2e8f0;
    }
    button.small { padding: 5px 9px; font-size: 12px; }
    input[type="text"], textarea {
      width: 100%;
      padding: 9px 11px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--bg);
      color: #f8fafc;
      font-size: 13px;
      font-family: inherit;
    }
    input.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    textarea { resize: vertical; min-height: 68px; }
    label.check {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12.5px;
      color: #cbd5e1;
      cursor: pointer;
    }
    .result-box {
      padding: 12px;
      border-radius: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-size: 12px;
      color: #bae6fd;
      min-height: 64px;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      margin: 0;
    }
    .result-meta {
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
      font-size: 12px;
      color: var(--muted);
    }
    .stat-bar {
      display: flex;
      gap: 14px;
      flex-wrap: wrap;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      align-items: center;
    }
    .stat { display: flex; flex-direction: column; gap: 2px; min-width: 120px; }
    .stat .label { font-size: 11px; color: var(--dim); text-transform: uppercase; letter-spacing: 0.04em; }
    .stat .value { font-size: 18px; font-weight: 700; color: #f8fafc; font-variant-numeric: tabular-nums; }
    .stat .value.green { color: #6ee7b7; }
    .wall-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 360px;
      overflow-y: auto;
      padding-right: 2px;
    }
    .wall-item {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
    }
    .wall-item-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 4px;
      font-size: 12px;
    }
    .wall-author { font-weight: 700; color: #e2e8f0; }
    .wall-meta { color: var(--dim); font-size: 11px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .wall-text { margin: 0; font-size: 13.5px; color: #f8fafc; word-break: break-word; }
    .wall-empty { color: var(--dim); font-size: 13px; padding: 14px; text-align: center; border: 1px dashed var(--border-strong); border-radius: 10px; }
    details {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
    }
    summary { cursor: pointer; font-size: 13px; font-weight: 600; color: #cbd5e1; }
    .qr-preview {
      margin-top: 10px;
      background: #fff;
      border-radius: 10px;
      padding: 8px;
      display: inline-block;
    }
    .qr-preview img { display: block; width: 160px; height: 160px; }
    .inspector-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 420px;
      overflow-y: auto;
    }
    .log-entry {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
    }
    .log-summary {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
      cursor: pointer;
    }
    .status-pill {
      padding: 2px 7px;
      border-radius: 6px;
      font-weight: 700;
      font-size: 11px;
    }
    .s-2xx { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; }
    .s-402 { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
    .s-err { background: rgba(251, 113, 133, 0.2); color: #fda4af; }
    .log-body {
      margin: 8px 0 0;
      padding: 8px;
      background: var(--bg);
      border-radius: 6px;
      border: 1px solid var(--border);
      white-space: pre-wrap;
      word-break: break-word;
      color: #cbd5e1;
      max-height: 220px;
      overflow: auto;
    }
    .char-count { font-size: 11.5px; color: var(--dim); margin-left: auto; }
    .hidden { display: none !important; }
    .error-text { color: var(--rose); font-size: 12.5px; }
    .ok-text { color: #6ee7b7; font-size: 12.5px; }
    footer {
      margin-top: 28px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 12.5px;
      color: var(--dim);
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="top-bar">
        <div class="brand">
          <h1>
            Nano402 &amp; WebNano
            <span class="badge">x402 v2</span>
            <span class="badge green">Live Edge Demo</span>
          </h1>
          <p class="subtitle">
            Test feeless HTTP 402 micropayments, 1-click &amp; 0-click <code>window.nano</code> browser payments, anti-spam paid posts, and HMAC prepaid API metering — running live on Cloudflare Workers + Durable Objects.
          </p>
        </div>
        <div class="repo-links">
          <a class="btn-link green" style="color:#022c22" href="${WEBNANO_WEB_WALLET_URL}" target="_blank" rel="noopener noreferrer">WebNano Web Wallet ↗</a>
          <a href="${NANO402_REPO_URL}" target="_blank" rel="noopener noreferrer">nano402 repo</a>
          <a href="${WEBNANO_REPO_URL}" target="_blank" rel="noopener noreferrer">webnano repo</a>
          <a href="${WEBNANO_RELEASE_URL}" target="_blank" rel="noopener noreferrer">WebNano v0.1.1</a>
        </div>
      </div>

      <div class="merchant-pill">
        <span>Merchant Address:</span>
        <span class="addr" id="merchant-addr">${escapeHtml(merchantAddress)}</span>
        <button id="btn-copy-merchant" class="secondary small" type="button">Copy</button>
        <span style="margin-left:auto">Base price: <strong>${escapeHtml(priceXno)} XNO</strong> <span style="color:#64748b">(+ a unique offset of at most 10^15 raw)</span></span>
      </div>

      <div>
        <div class="mode-switch" role="tablist" aria-label="Demo mode">
          <button id="mode-live" class="mode-btn active-live" type="button" role="tab" aria-selected="true">
            Live Mainnet (${escapeHtml(priceXno)} XNO)
          </button>
          <button id="mode-sandbox" class="mode-btn" type="button" role="tab" aria-selected="false">
            Simulated Sandbox (Free — No XNO Needed)
          </button>
        </div>
        <div id="mode-banner" class="mode-banner">
          <strong>Live Mainnet mode active:</strong> Uses real Nano confirmations (<code>nano:mainnet</code>), real QR/WebSocket or WebNano <code>window.nano</code> payments, and persistent Cloudflare Durable Object state.
        </div>
      </div>
    </header>

    <section id="webnano-banner" class="banner-card">
      <div class="banner-info">
        <h3 id="webnano-title">
          WebNano Extension Not Detected
          <span id="webnano-badge" class="badge amber">Optional for 1-Click</span>
        </h3>
        <p id="webnano-desc">
          Install WebNano v0.1.1 to unlock 1-click &amp; 0-click auto-approved <code>window.nano</code> payments right in your browser (or use the WebNano Web Wallet / QR modal / Simulated Sandbox without installing anything).
        </p>
        <ol id="webnano-steps" class="banner-steps">
          <li>Download the Chrome or Firefox ZIP below and extract it to a folder.</li>
          <li><strong>Chrome / Brave / Edge:</strong> open <code>chrome://extensions</code> → enable Developer mode → <em>Load unpacked</em>.</li>
          <li><strong>Firefox:</strong> open <code>about:debugging#/runtime/this-firefox</code> → <em>Load Temporary Add-on</em> → pick <code>manifest.json</code>.</li>
        </ol>
      </div>
      <div id="webnano-actions" class="banner-actions">
        <a class="btn-link green" href="${WEBNANO_WEB_WALLET_URL}" target="_blank" rel="noopener noreferrer">Open WebNano Web / Mobile Wallet</a>
        <a class="btn-link secondary" href="${WEBNANO_ANDROID_APK}" target="_blank" rel="noopener noreferrer">Android APK (v0.1.1)</a>
        <a class="btn-link secondary" href="${WEBNANO_CHROME_ZIP}" target="_blank" rel="noopener noreferrer">Chrome ZIP (v0.1.1)</a>
        <a class="btn-link secondary" href="${WEBNANO_FIREFOX_ZIP}" target="_blank" rel="noopener noreferrer">Firefox ZIP (v0.1.1)</a>
      </div>
    </section>

    <div class="grid">
      <section class="card full">
        <div class="card-head">
          <div>
            <h2>1. Pay-Per-Request API (x402 v2)</h2>
            <p class="desc">
              Compare a free baseline request against a protected endpoint returning <code>HTTP 402</code> with a Base64 <code>PAYMENT-REQUIRED</code> challenge. Try 1-click WebNano / QR modal or 0-click auto-approve mode.
            </p>
          </div>
          <span id="api-mode-badge" class="badge">nano:mainnet</span>
        </div>
        <div class="row">
          <button id="btn-free" class="secondary" type="button">Call /api/free (Baseline)</button>
          <button id="btn-paid-1click" type="button">Pay ${escapeHtml(priceXno)} XNO (1-Click / QR Modal)</button>
          <button id="btn-paid-auto" class="green" type="button">Auto-Pay ${escapeHtml(priceXno)} XNO (0-Click WebNano)</button>
        </div>
        <div class="result-meta" id="api-meta"></div>
        <pre class="result-box" id="api-output">Ready. Click any button above to run a request.</pre>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>2. Paid Message Wall</h2>
            <p class="desc">
              Anti-spam micropayments in action: posting costs <strong>${escapeHtml(priceXno)} XNO</strong>. Invalid inputs are rejected with <code>400</code> <em>before</em> issuing a payment challenge.
            </p>
          </div>
          <button id="btn-wall-refresh" class="secondary small" type="button">Refresh</button>
        </div>

        <form id="wall-form" style="display:flex;flex-direction:column;gap:8px">
          <input id="wall-author" type="text" maxlength="32" placeholder="Display name (optional, max 32 chars)" />
          <textarea id="wall-text" maxlength="140" placeholder="Write a message on the public wall (max 140 chars)..."></textarea>
          <div class="row" style="justify-content:space-between">
            <div style="display:flex;gap:12px;flex-wrap:wrap">
              <label class="check"><input id="wall-autopay" type="checkbox" checked /> Auto-Pay (0-Click)</label>
              <label class="check"><input id="wall-use-session" type="checkbox" /> Use Prepaid Session if funded</label>
            </div>
            <span class="char-count" id="wall-count">0 / 140</span>
          </div>
          <div class="row">
            <button id="btn-wall-post" type="submit">Post for ${escapeHtml(priceXno)} XNO</button>
            <span id="wall-status" class="muted" style="font-size:12px"></span>
          </div>
        </form>

        <div id="wall-list" class="wall-list">
          <div class="wall-empty">Loading wall messages...</div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>3. Prepaid Session Metering</h2>
            <p class="desc">
              Top up once using the 2-step intent flow (blocks WebSocket front-running), then make instant metered API calls using an HMAC-SHA256 Bearer token with zero wallet popups.
            </p>
          </div>
        </div>

        <div class="stat-bar">
          <div class="stat">
            <span class="label">Session Balance</span>
            <span class="value green" id="sess-balance">0 XNO</span>
          </div>
          <div class="stat">
            <span class="label">Remaining Calls</span>
            <span class="value" id="sess-calls">0</span>
          </div>
          <div class="stat">
            <span class="label">Last Latency</span>
            <span class="value" id="sess-latency">—</span>
          </div>
        </div>

        <div class="row" style="align-items:stretch">
          <input id="topup-amount" class="mono" type="text" value="0.0005" style="flex:1;min-width:120px" placeholder="Top-up XNO (e.g. 0.0005)" />
          <button id="btn-topup-webnano" class="green" type="button">1-Click Top Up</button>
        </div>

        <div class="row">
          <button id="btn-meter-call" type="button">Call Metered API (-${escapeHtml(priceXno)} XNO)</button>
          <button id="btn-meter-burst" class="amber" type="button">Burst x3 Calls</button>
          <button id="btn-balance" class="secondary" type="button">Check Balance</button>
          <button id="btn-clear-token" class="secondary" type="button">Clear Session</button>
        </div>

        <div class="result-meta" id="sess-status">No active session in this mode.</div>

        <details id="manual-topup-details">
          <summary>Manual QR / Hash Top-Up (Without WebNano)</summary>
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px">
            <p class="desc">Create a top-up intent with a unique exact raw amount, scan the QR code or paste the raw amount into a wallet that sends exact raw amounts, then paste the confirmed block hash. Wallets that round to 6 decimals cannot pay it.</p>
            <div class="row">
              <button id="btn-topup-info" class="secondary small" type="button">Get Top-Up Info</button>
              <button id="btn-intent" class="small" type="button">Create Top-Up Intent</button>
            </div>
            <div id="intent-qr-wrap" class="hidden">
              <div class="qr-preview"><img id="intent-qr-img" alt="Top-up QR code" /></div>
              <div class="row" style="margin-top:10px">
                <a id="intent-wallet-link" class="btn-link small" href="#">Open in Nano Wallet</a>
                <button id="btn-intent-webwallet" class="green small" type="button">Pay with WebNano Web</button>
                <button id="btn-intent-copy-amt" class="secondary small" type="button">Copy Raw Amount</button>
              </div>
              <div id="intent-qr-meta" style="font-size:11.5px;color:#cbd5e1;margin-top:6px;word-break:break-all"></div>
              <div id="intent-poll-status" style="font-size:11.5px;color:#38bdf8;margin-top:4px"></div>
            </div>
            <input id="topup-hash" class="mono" type="text" placeholder="64-character confirmed Nano send block hash" />
            <div class="row">
              <button id="btn-topup" class="green small" type="button">Verify &amp; Top Up</button>
            </div>
          </div>
        </details>

        <pre class="result-box" id="sess-output">Session logs appear here.</pre>
      </section>

      <section class="card full">
        <div class="card-head">
          <div>
            <h2>Live x402 v2 Protocol Inspector</h2>
            <p class="desc">
              Every request made from this page is captured below with decoded <code>PAYMENT-REQUIRED</code>, <code>PAYMENT-SIGNATURE</code>, <code>PAYMENT-RESPONSE</code>, and <code>X-Nano402-Balance-Raw</code> headers.
            </p>
          </div>
          <button id="btn-clear-logs" class="secondary small" type="button">Clear Logs</button>
        </div>
        <div id="inspector-list" class="inspector-list">
          <div class="wall-empty">No requests captured yet. Click any demo button above to inspect live x402 v2 headers.</div>
        </div>
      </section>
    </div>

    <footer>
      <span>Nano402 Edge Demo · Stateless HMAC challenges + SQLite Durable Object replay protection</span>
      <span><a href="${WEBNANO_WEB_WALLET_URL}" target="_blank" rel="noopener noreferrer">WebNano Web Wallet</a> · <a href="/api">JSON API Manifest</a> · <a href="/health">Health Check</a></span>
    </footer>
  </main>

  <script>
    window.NANO402_CONFIG = ${safeJsonForScript(config)};
    window.NANO402_POLL_URL = "/api/check-payment";
    window.NANO402_WEB_WALLET_URL = ${safeJsonForScript(WEBNANO_WEB_WALLET_URL)};
  </script>
  <script src="/nano402-widget.js?v=4"></script>
  <script>
    (function () {
      const cfg = window.NANO402_CONFIG;
      const RAW_PER_XNO = 1000000000000000000000000000000n;
      const SANDBOX_INITIAL_BALANCE_RAW = 100000000000000000000000000000000n;
      const HEX64_RE = /^[0-9a-fA-F]{64}$/;
      const MAX_LOGS = 20;

      const state = {
        mode: "live", // "live" | "sandbox"
        connectedAddress: "",
        intentToken: "",
        intentAmountRaw: "",
        logs: [],
      };

      const $ = (id) => document.getElementById(id);

      function tokenKey() {
        return state.mode === "sandbox"
          ? "nano402_demo_token_sandbox"
          : "nano402_demo_token_live";
      }

      function getToken() {
        return localStorage.getItem(tokenKey()) || "";
      }

      function setToken(tok) {
        if (tok) localStorage.setItem(tokenKey(), tok);
        else localStorage.removeItem(tokenKey());
      }

      function endpoints() {
        if (state.mode === "sandbox") {
          return {
            paid: "/api/sandbox/paid",
            wall: "/api/sandbox/wall",
            topupInfo: "/api/sandbox/sessions/topup",
            intent: "/api/sandbox/sessions/topup/intent",
            topup: "/api/sandbox/sessions/topup",
            balance: "/api/sandbox/sessions/balance",
            renew: "/api/sandbox/sessions/renew",
            network: "nano:test",
          };
        }
        return {
          paid: "/api/paid",
          wall: "/api/wall",
          topupInfo: "/api/sessions/topup",
          intent: "/api/sessions/topup/intent",
          topup: "/api/sessions/topup",
          balance: "/api/sessions/balance",
          renew: "/api/sessions/renew",
          network: cfg.network || "nano:mainnet",
        };
      }

      // Returns a usable token. An expired one is renewed, never dropped, because its balance
      // still belongs to the user. Only a token the server refuses to renew is removed.
      async function getFreshToken() {
        const tok = getToken();
        if (!tok) return "";
        let exp = 0;
        try {
          exp = Number(JSON.parse(atob(tok.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))).exp) || 0;
        } catch {}
        if (exp - 5 > Date.now() / 1000) return tok;
        const res = await inspectedFetch(endpoints().renew, {
          method: "POST",
          headers: { Authorization: "Bearer " + tok },
        });
        if (res.status === 401) {
          setToken("");
          return "";
        }
        const data = await res.json();
        if (!res.ok || !data.token) {
          throw new Error(data.error || "Could not renew the session (HTTP " + res.status + ")");
        }
        setToken(data.token);
        return data.token;
      }

      function xnoToRaw(xno) {
        const s = String(xno || "").trim();
        if (!/^\\d+(?:\\.\\d{1,30})?$/.test(s)) {
          throw new Error("Invalid XNO amount");
        }
        const parts = s.split(".");
        const whole = parts[0];
        const frac = (parts[1] || "").padEnd(30, "0");
        return BigInt(whole) * RAW_PER_XNO + BigInt(frac);
      }
      const PRICE_RAW = xnoToRaw(cfg.priceXno || "0.0001");

      function rawToXno(rawStr) {
        try {
          const raw = BigInt(rawStr || "0");
          const whole = raw / RAW_PER_XNO;
          const frac = (raw % RAW_PER_XNO).toString().padStart(30, "0").replace(/0+$/, "");
          return frac ? whole.toString() + "." + frac : whole.toString();
        } catch {
          return "0";
        }
      }

      function randomHex(byteLen) {
        const bytes = new Uint8Array(byteLen);
        crypto.getRandomValues(bytes);
        let out = "";
        for (let i = 0; i < bytes.length; i++) {
          out += bytes[i].toString(16).padStart(2, "0");
        }
        return out.toUpperCase();
      }

      function decodeBase64JsonHeader(b64) {
        if (!b64) return null;
        try {
          return JSON.parse(atob(b64));
        } catch {
          return { raw: b64 };
        }
      }

      function encodeBase64Json(obj) {
        return btoa(JSON.stringify(obj));
      }

      function makeExplorerLink(hash) {
        if (!HEX64_RE.test(hash || "")) return null;
        const a = document.createElement("a");
        a.href = "https://blocklattice.io/block/" + encodeURIComponent(hash.toUpperCase());
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = hash.slice(0, 10) + "..." + hash.slice(-8) + " ↗";
        return a;
      }

      function setOutput(el, label, data) {
        el.textContent =
          label + "\\n" + (typeof data === "string" ? data : JSON.stringify(data, null, 2));
      }

      function formatTimeAgo(unixSec) {
        const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(unixSec || 0));
        if (diff < 60) return diff + "s ago";
        if (diff < 3600) return Math.floor(diff / 60) + "m ago";
        if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
        return Math.floor(diff / 86400) + "d ago";
      }

      function addInspectorLog(entry) {
        state.logs.unshift(entry);
        if (state.logs.length > MAX_LOGS) state.logs.pop();
        renderInspector();
      }

      function renderInspector() {
        const container = $("inspector-list");
        container.textContent = "";
        if (state.logs.length === 0) {
          const empty = document.createElement("div");
          empty.className = "wall-empty";
          empty.textContent = "No requests captured yet. Click any demo button above to inspect live x402 v2 headers.";
          container.appendChild(empty);
          return;
        }
        for (const item of state.logs) {
          const card = document.createElement("details");
          card.className = "log-entry";
          if (item === state.logs[0]) card.open = true;

          const sum = document.createElement("summary");
          sum.className = "log-summary";

          const pill = document.createElement("span");
          pill.className =
            "status-pill " +
            (item.status === 402
              ? "s-402"
              : item.status >= 200 && item.status < 300
                ? "s-2xx"
                : "s-err");
          pill.textContent = String(item.status);

          const methodEl = document.createElement("strong");
          methodEl.textContent = item.method + " " + item.path;

          const meta = document.createElement("span");
          meta.style.color = "#94a3b8";
          meta.textContent = item.latencyMs + "ms · " + item.time;

          sum.appendChild(pill);
          sum.appendChild(methodEl);
          sum.appendChild(meta);

          for (const tag of item.tags || []) {
            const b = document.createElement("span");
            b.className = "badge";
            b.style.fontSize = "10px";
            b.textContent = tag;
            sum.appendChild(b);
          }

          const pre = document.createElement("pre");
          pre.className = "log-body";
          pre.textContent = JSON.stringify(item.details, null, 2);

          card.appendChild(sum);
          card.appendChild(pre);
          container.appendChild(card);
        }
      }

      async function inspectedFetch(input, init) {
        const method =
          (init && init.method) ||
          (input instanceof Request ? input.method : "GET");
        const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        let path = rawUrl;
        try {
          const parsed = new URL(rawUrl, window.location.origin);
          path = parsed.pathname + parsed.search;
        } catch {}

        const reqHeaders = new Headers(
          input instanceof Request ? input.headers : undefined
        );
        if (init && init.headers) {
          new Headers(init.headers).forEach((v, k) => reqHeaders.set(k, v));
        }

        const start = performance.now();
        const res = await fetch(input, init);
        const latencyMs = Math.round(performance.now() - start);

        const tags = [];
        const details = {
          request: { method, path },
          response: { status: res.status, latencyMs },
        };

        const reqSig = reqHeaders.get("PAYMENT-SIGNATURE");
        if (reqSig) {
          tags.push("PAYMENT-SIGNATURE");
          details.request["PAYMENT-SIGNATURE"] = decodeBase64JsonHeader(reqSig);
        }
        if (reqHeaders.get("Authorization")) {
          tags.push("Bearer");
          details.request.Authorization = "Bearer <redacted>";
        }

        const prHeader = res.headers.get("PAYMENT-REQUIRED");
        if (prHeader) {
          tags.push("PAYMENT-REQUIRED");
          details.response["PAYMENT-REQUIRED"] = decodeBase64JsonHeader(prHeader);
        }
        const settleHeader = res.headers.get("PAYMENT-RESPONSE");
        if (settleHeader) {
          tags.push("PAYMENT-RESPONSE");
          details.response["PAYMENT-RESPONSE"] = decodeBase64JsonHeader(settleHeader);
        }
        const balHeader = res.headers.get("X-Nano402-Balance-Raw");
        if (balHeader) {
          tags.push("Balance: " + rawToXno(balHeader) + " XNO");
          details.response["X-Nano402-Balance-Raw"] = balHeader;
        }

        try {
          details.response.body = await res.clone().json();
        } catch {
          // ignore non-JSON body
        }

        const isPollCheck = path.startsWith("/api/check-payment");
        const foundPollHit =
          isPollCheck &&
          details.response.body &&
          details.response.body.found === true;
        if (!isPollCheck || foundPollHit) {
          addInspectorLog({
            method,
            path,
            status: res.status,
            latencyMs,
            time: new Date().toLocaleTimeString(),
            tags,
            details,
          });
        }
        return res;
      }

      function buildSandboxBlock(amountRawStr) {
        if (!cfg.merchantPubKeyHex || !HEX64_RE.test(cfg.merchantPubKeyHex)) {
          throw new Error("Server missing merchantPubKeyHex for sandbox mode");
        }
        const amountRaw = BigInt(amountRawStr);
        const nextBalance = SANDBOX_INITIAL_BALANCE_RAW - amountRaw;
        if (nextBalance < 0n) {
          throw new Error("Sandbox simulated payment exceeds 100 XNO limit");
        }
        return {
          type: "state",
          account: cfg.sandboxAccount,
          previous: cfg.sandboxPrevious,
          representative: cfg.sandboxAccount,
          balance: nextBalance.toString(),
          link: cfg.merchantPubKeyHex,
          signature: randomHex(64),
          work: "0000000000000000",
        };
      }

      async function sandboxPayRequest(url, init) {
        const res1 = await inspectedFetch(url, init);
        if (res1.status !== 402) return res1;
        const prHeader = res1.headers.get("PAYMENT-REQUIRED");
        const decoded = decodeBase64JsonHeader(prHeader);
        const accepted = decoded && decoded.accepts && decoded.accepts[0];
        if (!accepted) {
          throw new Error("Sandbox 402 missing accepts[0]");
        }
        const block = buildSandboxBlock(accepted.amount);
        const payload = {
          x402Version: 2,
          accepted,
          payload: {
            block,
            challengeId: accepted.extra && accepted.extra.challengeId,
          },
          resource: decoded.resource,
        };
        const headers = new Headers((init && init.headers) || undefined);
        headers.set("PAYMENT-SIGNATURE", encodeBase64Json(payload));
        return inspectedFetch(url, { ...(init || {}), headers });
      }

      function getWebNano() {
        const n = window.nano;
        return n && n.isWebNano && typeof n.send === "function" ? n : null;
      }

      async function updateWebNanoBanner() {
        const banner = $("webnano-banner");
        const title = $("webnano-title");
        const badge = $("webnano-badge");
        const desc = $("webnano-desc");
        const steps = $("webnano-steps");
        const actions = $("webnano-actions");
        const wn = getWebNano();

        if (!wn) {
          banner.classList.remove("connected");
          title.textContent = "WebNano Extension Not Detected ";
          badge.className = "badge amber";
          badge.textContent = "Optional for 1-Click";
          title.appendChild(badge);
          steps.classList.remove("hidden");
          return;
        }

        banner.classList.add("connected");
        steps.classList.add("hidden");
        actions.textContent = "";

        title.textContent = "WebNano v" + (wn.version || "0.1.1") + " Detected ";
        badge.className = "badge green";
        badge.textContent = state.connectedAddress ? "Connected" : "Ready";
        title.appendChild(badge);

        const webWalletLink = document.createElement("a");
        webWalletLink.className = "btn-link secondary small";
        webWalletLink.href = window.NANO402_WEB_WALLET_URL || "${WEBNANO_WEB_WALLET_URL}";
        webWalletLink.target = "_blank";
        webWalletLink.rel = "noopener noreferrer";
        webWalletLink.textContent = "Web / Mobile Wallet ↗";

        if (state.connectedAddress) {
          desc.textContent =
            "Connected as " +
            state.connectedAddress +
            ". Tip: open WebNano and enable Auto-Approve for this origin (e.g. up to 0.01 XNO) to experience instant 0-click payments.";
          const pill = document.createElement("span");
          pill.className = "badge green";
          pill.textContent =
            state.connectedAddress.slice(0, 10) +
            "..." +
            state.connectedAddress.slice(-6);
          actions.appendChild(pill);
          actions.appendChild(webWalletLink);
        } else {
          desc.textContent =
            "WebNano is active in this browser! Connect your pocket-change account to test 1-click & 0-click window.nano payments.";
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "green";
          btn.textContent = "Connect WebNano";
          btn.onclick = async () => {
            try {
              const info = await wn.enable();
              if (info && info.address) {
                state.connectedAddress = info.address;
                updateWebNanoBanner();
              }
            } catch (err) {
              desc.textContent = "Connection cancelled: " + String(err && err.message || err);
            }
          };
          actions.appendChild(btn);
          actions.appendChild(webWalletLink);

          try {
            if (typeof wn.isEnabled === "function") {
              const en = await wn.isEnabled();
              if (en && en.enabled && typeof wn.getAccount === "function") {
                const acct = await wn.getAccount();
                if (acct && acct.address) {
                  state.connectedAddress = acct.address;
                  updateWebNanoBanner();
                }
              }
            }
          } catch {
            // wallet locked or denied
          }
        }
      }

      function renderMode() {
        const isSandbox = state.mode === "sandbox";
        $("mode-live").className = "mode-btn" + (isSandbox ? "" : " active-live");
        $("mode-sandbox").className = "mode-btn" + (isSandbox ? " active-sandbox" : "");
        $("mode-live").setAttribute("aria-selected", String(!isSandbox));
        $("mode-sandbox").setAttribute("aria-selected", String(isSandbox));

        const banner = $("mode-banner");
        banner.textContent = "";
        const strong = document.createElement("strong");
        if (isSandbox) {
          banner.className = "mode-banner sandbox";
          strong.textContent = "Simulated Sandbox mode active (Free): ";
          banner.appendChild(strong);
          banner.appendChild(
            document.createTextNode(
              "Runs the real x402 v2 challenge, BLAKE2b-256 hashing, HMAC sessions, and isolated Durable Object ledger on nano:test — zero real XNO required."
            )
          );
          $("api-mode-badge").className = "badge amber";
          $("api-mode-badge").textContent = "nano:test (sandbox)";
          $("manual-topup-details").classList.add("hidden");
        } else {
          banner.className = "mode-banner";
          strong.textContent = "Live Mainnet mode active: ";
          banner.appendChild(strong);
          banner.appendChild(
            document.createTextNode(
              "Uses real Nano confirmations (nano:mainnet), real QR/WebSocket or WebNano window.nano payments, and persistent Cloudflare Durable Object state."
            )
          );
          $("api-mode-badge").className = "badge";
          $("api-mode-badge").textContent = cfg.network || "nano:mainnet";
          $("manual-topup-details").classList.remove("hidden");
        }

        state.intentToken = "";
        state.intentAmountRaw = "";
        stopIntentAutoDetect();
        $("intent-qr-wrap").classList.add("hidden");
        refreshBalanceDisplay(false);
        loadWall();
      }

      function updateBalanceUi(balanceRaw) {
        const balXno = rawToXno(balanceRaw);
        $("sess-balance").textContent = balXno + " XNO";
        let calls = 0;
        try {
          calls = Number(BigInt(balanceRaw || "0") / PRICE_RAW);
        } catch {}
        $("sess-calls").textContent = String(calls);
      }

      async function refreshBalanceDisplay(logErrors) {
        try {
          const token = await getFreshToken();
          if (!token) {
            updateBalanceUi("0");
            $("sess-status").textContent = "No active session in " + state.mode + " mode.";
            return;
          }
          const ep = endpoints();
          const res = await inspectedFetch(ep.balance, {
            headers: { Authorization: "Bearer " + token },
          });
          const data = await res.json();
          if (res.ok) {
            updateBalanceUi(data.balanceRaw || "0");
            $("sess-status").textContent = "Active session (" + data.sessionId + ")";
          } else {
            updateBalanceUi("0");
            $("sess-status").textContent = "Session expired or invalid — click Clear Session.";
            if (logErrors) setOutput($("sess-output"), "GET " + ep.balance + " -> " + res.status, data);
          }
        } catch (err) {
          if (logErrors) setOutput($("sess-output"), "Balance check failed", String(err));
        }
      }

      function renderWallMessages(messages) {
        const list = $("wall-list");
        list.textContent = "";
        if (!Array.isArray(messages) || messages.length === 0) {
          const empty = document.createElement("div");
          empty.className = "wall-empty";
          empty.textContent =
            state.mode === "sandbox"
              ? "No sandbox posts yet. Be the first to post for free!"
              : "No live posts yet. Be the first to post for " + cfg.priceXno + " XNO!";
          list.appendChild(empty);
          return;
        }

        for (const msg of messages) {
          const item = document.createElement("div");
          item.className = "wall-item";

          const head = document.createElement("div");
          head.className = "wall-item-head";

          const author = document.createElement("span");
          author.className = "wall-author";
          author.textContent = msg.author || "Anonymous";

          const meta = document.createElement("span");
          meta.className = "wall-meta";

          const via = document.createElement("span");
          via.className = "badge" + (msg.paidVia === "session" ? " green" : "");
          via.style.fontSize = "10px";
          via.textContent =
            msg.paidVia === "session" ? "prepaid session" : (msg.amountXno || cfg.priceXno) + " XNO";
          meta.appendChild(via);

          const ts = document.createElement("span");
          ts.textContent = formatTimeAgo(msg.createdAt);
          meta.appendChild(ts);

          if (msg.transaction && state.mode === "live") {
            const link = makeExplorerLink(msg.transaction);
            if (link) meta.appendChild(link);
          } else if (msg.transaction && HEX64_RE.test(msg.transaction)) {
            const txTag = document.createElement("span");
            txTag.textContent = "tx:" + msg.transaction.slice(0, 8);
            meta.appendChild(txTag);
          }

          head.appendChild(author);
          head.appendChild(meta);

          const text = document.createElement("p");
          text.className = "wall-text";
          text.textContent = msg.text || "";

          item.appendChild(head);
          item.appendChild(text);
          list.appendChild(item);
        }
      }

      async function loadWall() {
        const ep = endpoints();
        try {
          const res = await fetch(ep.wall);
          const data = await res.json();
          if (res.ok) renderWallMessages(data.messages || []);
        } catch {
          // ignore transient refresh failure
        }
      }

      function showApiMeta(latencyMs, data) {
        const meta = $("api-meta");
        meta.textContent = "";
        const lat = document.createElement("span");
        lat.textContent = "Total flow: " + latencyMs + "ms";
        meta.appendChild(lat);
        if (data && data.transaction && state.mode === "live") {
          const link = makeExplorerLink(data.transaction);
          if (link) {
            const sep = document.createElement("span");
            sep.textContent = "· Tx: ";
            meta.appendChild(sep);
            meta.appendChild(link);
          }
        }
      }

      // --- Event bindings ---
      $("mode-live").onclick = () => {
        state.mode = "live";
        renderMode();
      };
      $("mode-sandbox").onclick = () => {
        state.mode = "sandbox";
        renderMode();
      };

      $("btn-copy-merchant").onclick = async () => {
        try {
          await navigator.clipboard.writeText(cfg.merchantAddress);
          $("btn-copy-merchant").textContent = "Copied!";
          setTimeout(() => ($("btn-copy-merchant").textContent = "Copy"), 1500);
        } catch {
          $("btn-copy-merchant").textContent = "Failed";
        }
      };

      $("btn-free").onclick = async () => {
        const t0 = performance.now();
        const res = await inspectedFetch("/api/free");
        const data = await res.json();
        showApiMeta(Math.round(performance.now() - t0), data);
        setOutput($("api-output"), "GET /api/free -> " + res.status, data);
      };

      $("btn-paid-1click").onclick = async () => {
        const ep = endpoints();
        const t0 = performance.now();
        try {
          const res =
            state.mode === "sandbox"
              ? await sandboxPayRequest(ep.paid)
              : await window.Nano402Widget.createNano402BrowserFetch({
                  fetchImpl: inspectedFetch,
                })(ep.paid);
          const data = await res.json();
          showApiMeta(Math.round(performance.now() - t0), data);
          setOutput($("api-output"), "GET " + ep.paid + " -> " + res.status, data);
        } catch (err) {
          setOutput($("api-output"), "Payment aborted", String(err && err.message || err));
        }
      };

      $("btn-paid-auto").onclick = async () => {
        const ep = endpoints();
        const t0 = performance.now();
        try {
          const res =
            state.mode === "sandbox"
              ? await sandboxPayRequest(ep.paid)
              : await window.Nano402Widget.createNano402BrowserFetch({
                  autoPayWithWebNano: true,
                  fetchImpl: inspectedFetch,
                })(ep.paid);
          const data = await res.json();
          showApiMeta(Math.round(performance.now() - t0), data);
          setOutput($("api-output"), "GET " + ep.paid + " -> " + res.status, data);
        } catch (err) {
          setOutput($("api-output"), "Auto-pay aborted", String(err && err.message || err));
        }
      };

      $("wall-text").oninput = () => {
        $("wall-count").textContent = $("wall-text").value.length + " / 140";
      };

      $("btn-wall-refresh").onclick = () => loadWall();

      $("wall-form").onsubmit = async (e) => {
        e.preventDefault();
        const ep = endpoints();
        const author = $("wall-author").value.trim();
        const text = $("wall-text").value.trim();
        const autoPay = $("wall-autopay").checked;
        const useSession = $("wall-use-session").checked;
        const statusEl = $("wall-status");
        const postBtn = $("btn-wall-post");

        statusEl.className = "";
        statusEl.textContent = "Submitting...";
        postBtn.disabled = true;

        const body = JSON.stringify({ author: author || undefined, text });
        const headers = { "Content-Type": "application/json" };
        const tok = getToken();
        if (useSession && tok) {
          headers.Authorization = "Bearer " + tok;
        }
        const init = { method: "POST", headers, body };

        try {
          const res =
            state.mode === "sandbox"
              ? await sandboxPayRequest(ep.wall, init)
              : await window.Nano402Widget.createNano402BrowserFetch({
                  autoPayWithWebNano: autoPay,
                  fetchImpl: inspectedFetch,
                })(ep.wall, init);

          const data = await res.json();
          if (res.ok) {
            $("wall-text").value = "";
            $("wall-count").textContent = "0 / 140";
            statusEl.className = "ok-text";
            statusEl.textContent = "Posted!";
            renderWallMessages(data.messages || []);
            const bal = res.headers.get("X-Nano402-Balance-Raw");
            if (bal) updateBalanceUi(bal);
          } else {
            statusEl.className = "error-text";
            statusEl.textContent = data.error || ("HTTP " + res.status);
          }
        } catch (err) {
          statusEl.className = "error-text";
          statusEl.textContent = String(err && err.message || err);
        } finally {
          postBtn.disabled = false;
        }
      };

      $("btn-topup-webnano").onclick = async () => {
        const ep = endpoints();
        const amountXno = $("topup-amount").value.trim() || "0.0005";
        const out = $("sess-output");
        let headers = { "Content-Type": "application/json" };

        try {
          let tok = await getFreshToken();
          if (tok) headers.Authorization = "Bearer " + tok;
          let intentRes = await inspectedFetch(ep.intent, {
            method: "POST",
            headers,
            body: JSON.stringify({ amountXno }),
          });
          if (intentRes.status === 401 && tok) {
            setToken("");
            tok = "";
            headers = { "Content-Type": "application/json" };
            intentRes = await inspectedFetch(ep.intent, {
              method: "POST",
              headers,
              body: JSON.stringify({ amountXno }),
            });
          }
          const intentData = await intentRes.json();
          if (!intentRes.ok || !intentData.intentToken) {
            setOutput(out, "POST " + ep.intent + " -> " + intentRes.status, intentData);
            return;
          }

          let proof;
          if (state.mode === "sandbox") {
            proof = {
              block: buildSandboxBlock(intentData.amountRaw),
              intentToken: intentData.intentToken,
            };
          } else {
            const wn = getWebNano();
            if (!wn) {
              state.intentToken = intentData.intentToken;
              state.intentAmountRaw = intentData.amountRaw;
              $("manual-topup-details").open = true;
              showIntentQr(intentData);
              setOutput(
                out,
                "WebNano not installed — scan QR below and paste block hash",
                intentData
              );
              return;
            }
            const sent = await wn.send({
              to: intentData.payTo,
              amountRaw: intentData.amountRaw,
              memo: "Nano402 prepaid session top-up",
            });
            proof = {
              hash: sent.hash,
              block: sent.block,
              intentToken: intentData.intentToken,
            };
          }

          const topupRes = await inspectedFetch(ep.topup, {
            method: "POST",
            headers,
            body: JSON.stringify(proof),
          });
          const topupData = await topupRes.json();
          if (topupRes.ok && topupData.token) {
            setToken(topupData.token);
            updateBalanceUi(topupData.balanceRaw || "0");
            $("sess-status").textContent = "Active session (" + topupData.sessionId + ")";
          }
          setOutput(out, "POST " + ep.topup + " -> " + topupRes.status, topupData);
        } catch (err) {
          setOutput(out, "Top-up aborted", String(err && err.message || err));
        }
      };

      const SAFE_NANO_URI_RE =
        /^nano:(?:nano|xrb)_[13][13-9a-km-uw-z]{59}\\?amount=\\d+$/;
      const REJECTED_TOPUP_CODES = new Set([
        "BLOCK_TOO_OLD",
        "AMOUNT_MISMATCH",
        "DESTINATION_MISMATCH",
        "WRONG_SUBTYPE",
        "BLOCK_REPLAY",
        "INVALID_PROOF",
        "BLOCK_MISMATCH",
        "INSUFFICIENT_AMOUNT",
        "TIMESTAMP_INVALID",
      ]);

      let intentPollTimer = null;
      let intentPolling = false;
      let topupSubmitting = false;
      let intentExpiresAt = 0;
      let intentPayTo = "";
      let sentTopupProof = null;
      let rejectedTopupHashes = new Set();
      let intentPopup = null;
      let intentPopupTimer = null;
      let intentReqId = null;
      let intentMsgHandler = null;

      function detachIntentPopup() {
        if (intentMsgHandler) {
          window.removeEventListener("message", intentMsgHandler);
          intentMsgHandler = null;
        }
        if (intentPopupTimer !== null) {
          clearInterval(intentPopupTimer);
          intentPopupTimer = null;
        }
        intentPopup = null;
        intentReqId = null;
      }

      function onIntentVisibilityChange() {
        if (document.visibilityState === "visible") {
          void checkIntentPaymentPoll();
        }
      }

      function stopIntentAutoDetect() {
        detachIntentPopup();
        if (intentPollTimer !== null) {
          clearInterval(intentPollTimer);
          intentPollTimer = null;
        }
        document.removeEventListener("visibilitychange", onIntentVisibilityChange);
        intentPolling = false;
        intentExpiresAt = 0;
        intentPayTo = "";
        sentTopupProof = null;
        rejectedTopupHashes = new Set();
        const ps = $("intent-poll-status");
        if (ps) ps.textContent = "";
        const wb = $("btn-intent-webwallet");
        if (wb) {
          wb.disabled = false;
          wb.textContent = "Pay with WebNano Web";
        }
      }

      async function submitTopupProof(proof) {
        if (topupSubmitting || !state.intentToken) return;
        const hash = String(proof.hash || "").trim().toUpperCase();
        if (!HEX64_RE.test(hash)) {
          setOutput($("sess-output"), "Invalid hash", "Enter a valid 64-character hex Nano send block hash.");
          return;
        }
        topupSubmitting = true;
        const ps = $("intent-poll-status");
        const wb = $("btn-intent-webwallet");
        const btnTopup = $("btn-topup");
        btnTopup.disabled = true;
        if (wb) wb.disabled = true;
        if (ps) ps.textContent = "Verifying confirmed top-up on Nano ledger...";

        const ep = endpoints();
        const headers = { "Content-Type": "application/json" };
        const payload = {
          hash,
          intentToken: state.intentToken,
          ...(proof.block ? { block: proof.block } : sentTopupProof && sentTopupProof.hash === hash && sentTopupProof.block ? { block: sentTopupProof.block } : {}),
        };

        try {
          const tok = await getFreshToken();
          if (tok) headers.Authorization = "Bearer " + tok;
          const res = await inspectedFetch(ep.topup, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (res.ok && data.token) {
            setToken(data.token);
            state.intentToken = "";
            state.intentAmountRaw = "";
            stopIntentAutoDetect();
            $("intent-qr-wrap").classList.add("hidden");
            $("topup-hash").value = "";
            updateBalanceUi(data.balanceRaw || "0");
            $("sess-status").textContent = "Active session (" + data.sessionId + ")";
          } else {
            if (data && data.code && REJECTED_TOPUP_CODES.has(data.code)) {
              rejectedTopupHashes.add(hash);
            }
            if (ps) {
              ps.textContent = (data && data.error) || ("Verification failed (HTTP " + res.status + ")");
            }
          }
          setOutput($("sess-output"), "POST " + ep.topup + " -> " + res.status, data);
        } catch (err) {
          if (ps) ps.textContent = "Network error while verifying — click Verify & Top Up to retry.";
          setOutput($("sess-output"), "Top-up verify error", String(err && err.message || err));
        } finally {
          topupSubmitting = false;
          btnTopup.disabled = false;
          if (wb && state.intentToken) {
            wb.textContent = sentTopupProof ? "Retry Verification (Already Paid)" : "Pay with WebNano Web";
            wb.disabled = intentPopup !== null && !sentTopupProof;
          }
        }
      }

      async function checkIntentPaymentPoll() {
        if (
          state.mode !== "live" ||
          !state.intentToken ||
          !state.intentAmountRaw ||
          intentPolling ||
          topupSubmitting ||
          sentTopupProof
        ) {
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        if (intentExpiresAt && nowSec >= intentExpiresAt) {
          stopIntentAutoDetect();
          const ps = $("intent-poll-status");
          if (ps) ps.textContent = "Top-up intent expired — create a new intent.";
          return;
        }
        intentPolling = true;
        try {
          const res = await fetch("/api/check-payment", {
            method: "GET",
            headers: { "X-Nano402-Challenge": state.intentToken },
          });
          if (!res.ok) return;
          const data = await res.json();
          if (
            data &&
            data.found === true &&
            typeof data.hash === "string" &&
            HEX64_RE.test(data.hash) &&
            !topupSubmitting &&
            !sentTopupProof &&
            state.intentToken
          ) {
            const hash = data.hash.trim().toUpperCase();
            if (rejectedTopupHashes.has(hash)) return;
            $("topup-hash").value = hash;
            void submitTopupProof({ hash });
          }
        } catch {
          // Ignore transient poll errors
        } finally {
          intentPolling = false;
        }
      }

      function startIntentAutoDetect(data) {
        stopIntentAutoDetect();
        intentExpiresAt = Number(data.expiresAt) || Math.floor(Date.now() / 1000) + 300;
        intentPayTo = data.payTo || "";
        const ps = $("intent-poll-status");
        if (ps) ps.textContent = "Listening for your top-up payment (auto-detects on return)...";
        intentPollTimer = setInterval(() => {
          void checkIntentPaymentPoll();
        }, 3000);
        document.addEventListener("visibilitychange", onIntentVisibilityChange);
      }

      function showIntentQr(data) {
        const wrap = $("intent-qr-wrap");
        const img = $("intent-qr-img");
        const meta = $("intent-qr-meta");
        const walletLink = $("intent-wallet-link");
        img.src = "/api/qr?uri=" + encodeURIComponent(data.nanoUri);
        if (typeof data.nanoUri === "string" && SAFE_NANO_URI_RE.test(data.nanoUri)) {
          walletLink.href = data.nanoUri;
          walletLink.classList.remove("hidden");
        } else {
          walletLink.classList.add("hidden");
        }
        meta.textContent =
          "Send EXACTLY " + data.amountRaw + " raw (" + data.amountXno + " XNO) to " + data.payTo;
        wrap.classList.remove("hidden");
        startIntentAutoDetect(data);
      }

      $("btn-intent-copy-amt").onclick = async () => {
        if (!state.intentAmountRaw) return;
        try {
          await navigator.clipboard.writeText(state.intentAmountRaw);
          $("btn-intent-copy-amt").textContent = "Copied!";
          setTimeout(() => ($("btn-intent-copy-amt").textContent = "Copy Raw Amount"), 1500);
        } catch {
          $("btn-intent-copy-amt").textContent = "Failed";
        }
      };

      $("btn-intent-webwallet").onclick = () => {
        if (!state.intentToken || !state.intentAmountRaw || topupSubmitting) return;
        // Never reopen wallet popup if payment was already broadcast — only retry verification.
        if (sentTopupProof) {
          void submitTopupProof(sentTopupProof);
          return;
        }
        const webWalletBase = (window.NANO402_WEB_WALLET_URL || "${WEBNANO_WEB_WALLET_URL}").replace(/\\/+$/, "");
        let webWalletOrigin = "";
        try {
          webWalletOrigin = new URL(webWalletBase).origin;
        } catch {
          return;
        }

        detachIntentPopup();
        const reqBytes = new Uint8Array(12);
        crypto.getRandomValues(reqBytes);
        const reqId = Array.from(reqBytes, (b) => b.toString(16).padStart(2, "0")).join("");
        intentReqId = reqId;

        intentMsgHandler = (evt) => {
          if (!state.intentToken) return;
          if (evt.origin !== webWalletOrigin) return;
          if (!intentPopup || evt.source !== intentPopup) return;
          const d = evt.data;
          if (!d || d.type !== "webnano-pay-result" || d.reqId !== intentReqId) return;

          detachIntentPopup();
          const wb = $("btn-intent-webwallet");
          if (d.ok === true && typeof d.hash === "string" && HEX64_RE.test(d.hash)) {
            sentTopupProof = { hash: d.hash.trim().toUpperCase(), block: d.block };
            $("topup-hash").value = sentTopupProof.hash;
            wb.textContent = "Retry Verification (Already Paid)";
            wb.disabled = false;
            void submitTopupProof(sentTopupProof);
            return;
          }
          wb.disabled = false;
          const ps = $("intent-poll-status");
          if (ps) ps.textContent = d.error || "WebNano Web payment cancelled.";
        };

        window.addEventListener("message", intentMsgHandler);
        const params = new URLSearchParams({
          action: "pay",
          to: intentPayTo || cfg.merchantAddress,
          amountRaw: state.intentAmountRaw,
          memo: "Nano402 prepaid session top-up",
          origin: window.location.origin,
          reqId,
        });
        const popup = window.open(webWalletBase + "/?" + params.toString(), "webnano_topup", "width=440,height=720");
        if (!popup) {
          detachIntentPopup();
          const ps = $("intent-poll-status");
          if (ps) ps.textContent = "Popup blocked — tap Open in Nano Wallet or allow popups.";
          return;
        }
        intentPopup = popup;
        $("btn-intent-webwallet").disabled = true;
        intentPopupTimer = setInterval(() => {
          if (!intentPopup) return;
          let isClosed = false;
          try {
            isClosed = intentPopup.closed === true;
          } catch {
            isClosed = false;
          }
          if (isClosed) {
            detachIntentPopup();
            if (state.intentToken && !topupSubmitting && !sentTopupProof) {
              $("btn-intent-webwallet").disabled = false;
              void checkIntentPaymentPoll();
            }
          }
        }, 500);
      };

      $("btn-topup-info").onclick = async () => {
        const ep = endpoints();
        const res = await inspectedFetch(ep.topupInfo);
        setOutput($("sess-output"), "GET " + ep.topupInfo + " -> " + res.status, await res.json());
      };

      $("btn-intent").onclick = async () => {
        const ep = endpoints();
        const amountXno = $("topup-amount").value.trim() || "0.0005";
        const headers = { "Content-Type": "application/json" };
        let tok = await getFreshToken();
        if (tok) headers.Authorization = "Bearer " + tok;
        let res = await inspectedFetch(ep.intent, {
          method: "POST",
          headers,
          body: JSON.stringify({ amountXno }),
        });
        if (res.status === 401 && tok) {
          setToken("");
          tok = "";
          res = await inspectedFetch(ep.intent, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ amountXno }),
          });
        }
        const data = await res.json();
        if (res.ok && data.intentToken) {
          state.intentToken = data.intentToken;
          state.intentAmountRaw = data.amountRaw;
          if (state.mode === "live" && data.nanoUri) showIntentQr(data);
        }
        setOutput($("sess-output"), "POST " + ep.intent + " -> " + res.status, data);
      };

      $("btn-topup").onclick = () => {
        const hash = $("topup-hash").value.trim();
        void submitTopupProof({ hash });
      };

      async function runMeteredCall() {
        const tok = await getFreshToken();
        if (!tok) {
          setOutput($("sess-output"), "No active session", "Top up a session first.");
          return null;
        }
        const ep = endpoints();
        const t0 = performance.now();
        const res = await inspectedFetch(ep.paid, {
          headers: { Authorization: "Bearer " + tok },
        });
        const latencyMs = Math.round(performance.now() - t0);
        const bal = res.headers.get("X-Nano402-Balance-Raw");
        if (bal) updateBalanceUi(bal);
        $("sess-latency").textContent = latencyMs + "ms";
        const data = await res.json();
        setOutput($("sess-output"), "GET " + ep.paid + " (Bearer) -> " + res.status + " (" + latencyMs + "ms)", data);
        return { status: res.status, latencyMs };
      }

      $("btn-meter-call").onclick = () => runMeteredCall();

      $("btn-meter-burst").onclick = async () => {
        const results = [];
        for (let i = 0; i < 3; i++) {
          const r = await runMeteredCall();
          if (!r) return;
          results.push("#" + (i + 1) + ": HTTP " + r.status + " (" + r.latencyMs + "ms)");
        }
        setOutput($("sess-output"), "Burst x3 completed", results.join("\\n"));
      };

      $("btn-balance").onclick = () => refreshBalanceDisplay(true);

      $("btn-clear-token").onclick = () => {
        setToken("");
        state.intentToken = "";
        state.intentAmountRaw = "";
        stopIntentAutoDetect();
        $("intent-qr-wrap").classList.add("hidden");
        updateBalanceUi("0");
        $("sess-latency").textContent = "—";
        $("sess-status").textContent = "Session cleared for " + state.mode + " mode.";
        setOutput($("sess-output"), "Session state cleared", "You can now create a fresh top-up.");
      };

      $("btn-clear-logs").onclick = () => {
        state.logs = [];
        renderInspector();
      };

      // Init
      window.addEventListener("nano#initialized", () => updateWebNanoBanner());
      updateWebNanoBanner();
      renderMode();
      // Preserve reference for automated checks: /api/sessions/topup/intent
    })();
  </script>
</body>
</html>`;
}
