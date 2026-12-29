export function renderDemoHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Nano402 Demo — x402 v2 Paywall &amp; Prepaid Sessions</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 16px;
      font-family: system-ui, -apple-system, sans-serif;
      background: #020617;
      color: #f1f5f9;
    }
    main { max-width: 780px; margin: 0 auto; }
    h1 { margin: 0 0 6px; font-size: 28px; }
    .subtitle { margin: 0 0 24px; color: #94a3b8; font-size: 14px; }
    .grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); }
    .card {
      background: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 14px;
      padding: 20px;
    }
    .card h2 { margin: 0 0 6px; font-size: 16px; }
    .card p { margin: 0 0 12px; color: #94a3b8; font-size: 13px; line-height: 1.45; }
    button {
      padding: 9px 14px;
      border-radius: 8px;
      border: none;
      background: #209ce9;
      color: #fff;
      font-weight: 600;
      font-size: 13px;
      cursor: pointer;
    }
    button.secondary { background: #1e293b; border: 1px solid #334155; color: #e2e8f0; }
    button:hover { filter: brightness(1.08); }
    input {
      width: 100%;
      padding: 8px 10px;
      margin-bottom: 10px;
      border-radius: 8px;
      border: 1px solid #334155;
      background: #020617;
      color: #f8fafc;
      font-family: ui-monospace, monospace;
      font-size: 12px;
    }
    .row { display: flex; gap: 8px; flex-wrap: wrap; }
    pre {
      margin: 18px 0 0;
      padding: 14px;
      background: #0b1120;
      border: 1px solid #1e293b;
      border-radius: 12px;
      overflow-x: auto;
      font-size: 12px;
      color: #bae6fd;
      min-height: 96px;
    }
  </style>
</head>
<body>
  <main>
    <h1>Nano402 Edge Demo</h1>
    <p class="subtitle">x402 v2 micro-paywall, live QR/WebSocket widget, and HMAC-signed prepaid sessions for Nano (XNO).</p>

    <div class="grid">
      <section class="card">
        <h2>1. Free Endpoint</h2>
        <p>Calls <code>GET /api/free</code> directly without payment headers.</p>
        <button id="btn-free" class="secondary">Call /api/free</button>
      </section>

      <section class="card">
        <h2>2. Pay-Per-Request (x402 v2)</h2>
        <p>Calls <code>GET /api/paid</code> using <code>window.nano402Fetch</code>. Opens the QR + WebSocket + hash modal on HTTP 402.</p>
        <button id="btn-paid">Unlock /api/paid (0.0001 XNO)</button>
      </section>

      <section class="card" style="grid-column: 1 / -1;">
        <h2>3. Prepaid Session Top-Up &amp; Metering (2-Step Intent)</h2>
        <p>First create a top-up intent with a unique exact raw amount (<code>POST /api/sessions/topup/intent</code>), send that exact amount, then submit the confirmed block hash to mint an HMAC-SHA256 Bearer token.</p>
        <input id="topup-amount" type="text" value="0.0003" placeholder="Top-up amount in XNO (e.g. 0.0003)" />
        <input id="topup-hash" type="text" placeholder="64-character Nano send block hash" />
        <div class="row">
          <button id="btn-topup-info" class="secondary">Get Top-Up Info</button>
          <button id="btn-intent">Create Top-Up Intent</button>
          <button id="btn-topup">Verify &amp; Top Up</button>
          <button id="btn-balance" class="secondary">Check Balance</button>
          <button id="btn-paid-session">Call /api/paid with Token</button>
          <button id="btn-clear-token" class="secondary">Clear Saved Token</button>
        </div>
      </section>
    </div>

    <pre id="output">Ready. Click any button above to test Nano402.</pre>
  </main>

  <script src="/nano402-widget.js"></script>
  <script>
    const out = document.getElementById("output");
    let sessionToken = localStorage.getItem("nano402_demo_token") || "";
    let currentIntentToken = "";

    function show(label, data) {
      out.textContent = label + "\\n" + (typeof data === "string" ? data : JSON.stringify(data, null, 2));
    }

    document.getElementById("btn-free").onclick = async () => {
      const res = await fetch("/api/free");
      show("GET /api/free -> " + res.status, await res.json());
    };

    document.getElementById("btn-paid").onclick = async () => {
      try {
        const res = await window.nano402Fetch("/api/paid");
        show("GET /api/paid -> " + res.status, await res.json());
      } catch (err) {
        show("Paid request aborted", String(err));
      }
    };

    document.getElementById("btn-topup-info").onclick = async () => {
      const res = await fetch("/api/sessions/topup");
      show("GET /api/sessions/topup -> " + res.status, await res.json());
    };

    document.getElementById("btn-intent").onclick = async () => {
      const amountXno = document.getElementById("topup-amount").value.trim() || "0.0001";
      const headers = { "Content-Type": "application/json" };
      if (sessionToken) headers.Authorization = "Bearer " + sessionToken;
      const res = await fetch("/api/sessions/topup/intent", {
        method: "POST",
        headers,
        body: JSON.stringify({ amountXno }),
      });
      const data = await res.json();
      if (res.status === 401) {
        show("POST /api/sessions/topup/intent -> 401 (click Clear Saved Token if expired)", data);
        return;
      }
      if (res.ok && data.intentToken) {
        currentIntentToken = data.intentToken;
      }
      show("POST /api/sessions/topup/intent -> " + res.status, data);
    };

    document.getElementById("btn-topup").onclick = async () => {
      const hash = document.getElementById("topup-hash").value.trim();
      const headers = { "Content-Type": "application/json" };
      if (sessionToken) headers.Authorization = "Bearer " + sessionToken;
      const res = await fetch("/api/sessions/topup", {
        method: "POST",
        headers,
        body: JSON.stringify({ hash, intentToken: currentIntentToken }),
      });
      const data = await res.json();
      if (res.ok && data.token) {
        sessionToken = data.token;
        currentIntentToken = "";
        localStorage.setItem("nano402_demo_token", sessionToken);
      }
      show("POST /api/sessions/topup -> " + res.status, data);
    };

    document.getElementById("btn-balance").onclick = async () => {
      if (!sessionToken) return show("No session token yet", "Top up a session first.");
      const res = await fetch("/api/sessions/balance", {
        headers: { Authorization: "Bearer " + sessionToken },
      });
      show("GET /api/sessions/balance -> " + res.status, await res.json());
    };

    document.getElementById("btn-paid-session").onclick = async () => {
      if (!sessionToken) return show("No session token yet", "Top up a session first.");
      const res = await fetch("/api/paid", {
        headers: { Authorization: "Bearer " + sessionToken },
      });
      show("GET /api/paid (Bearer) -> " + res.status, await res.json());
    };

    document.getElementById("btn-clear-token").onclick = () => {
      sessionToken = "";
      currentIntentToken = "";
      localStorage.removeItem("nano402_demo_token");
      show("Session state cleared", "You can now create a fresh top-up intent.");
    };
  </script>
</body>
</html>`;
}
