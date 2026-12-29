import { describe, it, expect, afterEach } from "vitest";
import { bytesToHex, nanoAddressToPublicKey } from "../src/blake2b";
import app from "../src/index";
import { Nano402Ledger } from "../src/ledger-do";
import { SANDBOX_INITIAL_BALANCE_RAW } from "../src/sandbox-rpc";
import { createNano402BrowserFetch, renderPaymentQrSvg } from "../src/widget";
import {
  decodePaymentRequired,
  encodeBase64Json,
  encodePaymentRequired,
  rawToXno,
  xnoToRaw,
} from "../src/x402";
import { MERCHANT, OTHER, createFakeDurableObjectState } from "./fixtures";

function installMinimalDom() {
  const listeners = new Map<string, Array<(evt: unknown) => void>>();

  class FakeElement {
    tagName: string;
    style: Record<string, string> = {};
    attrs = new Map<string, string>();
    children: FakeElement[] = [];
    parent: FakeElement | null = null;
    textContent = "";
    value = "";
    title = "";
    src = "";
    alt = "";
    href = "";
    type = "";
    placeholder = "";
    autocomplete = "";
    spellcheck = false;
    width = 0;
    height = 0;
    disabled = false;
    onclick: ((e: unknown) => unknown) | null = null;
    onsubmit: ((e: { preventDefault: () => void }) => unknown) | null = null;

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
    }

    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    }

    appendChild(child: FakeElement) {
      child.parent = this;
      this.children.push(child);
      return child;
    }

    remove() {
      if (this.parent) {
        this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
      }
    }

    findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
      const out: FakeElement[] = [];
      if (predicate(this)) out.push(this);
      for (const c of this.children) {
        out.push(...c.findAll(predicate));
      }
      return out;
    }
  }

  const body = new FakeElement("body");
  const fakeDoc = {
    body,
    createElement: (tag: string) => new FakeElement(tag),
    addEventListener: (type: string, fn: (evt: unknown) => void) => {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
    removeEventListener: (type: string, fn: (evt: unknown) => void) => {
      const arr = listeners.get(type) ?? [];
      listeners.set(
        type,
        arr.filter((f) => f !== fn)
      );
    },
  };

  const prevDoc = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = fakeDoc;

  return {
    body,
    dispatchKey: (key: string) => {
      for (const fn of [...(listeners.get("keydown") ?? [])]) {
        fn({ key });
      }
    },
    restore: () => {
      (globalThis as Record<string, unknown>).document = prevDoc;
    },
  };
}

let restoreDom: (() => void) | null = null;
afterEach(() => {
  restoreDom?.();
  restoreDom = null;
});

describe("widget, QR endpoint, and demo page routes", () => {
  it("renderPaymentQrSvg produces valid SVG markup", () => {
    const svg = renderPaymentQrSvg(`nano:${MERCHANT}?amount=100000000000000000000000000`);
    expect(svg).toContain("<svg");
    expect(svg).toContain("</svg>");
  });

  it("ignores spoofed extra.amountXno, submits manual hash, and closes on Escape", async () => {
    const dom = installMinimalDom();
    restoreDom = dom.restore;

    const realAmountRaw = xnoToRaw("1.5");
    const prHeader = encodePaymentRequired({
      x402Version: 2,
      resource: { url: "https://example.com/api/paid" },
      accepts: [
        {
          scheme: "exact",
          network: "nano:mainnet",
          asset: "XNO",
          amount: realAmountRaw.toString(),
          payTo: MERCHANT,
          maxTimeoutSeconds: 120,
          extra: {
            amountXno: "0.0001", // Spoofed display string!
            challengeId: "c1",
            expiresAt: Math.floor(Date.now() / 1000) + 120,
          },
        },
      ],
    });

    let call = 0;
    const paidFetch = createNano402BrowserFetch({
      fetchImpl: async () => {
        call += 1;
        if (call === 1) {
          return new Response("pay", {
            status: 402,
            headers: { "PAYMENT-REQUIRED": prHeader },
          });
        }
        return new Response(JSON.stringify({ unlocked: true }), { status: 200 });
      },
    });

    const promise = paidFetch("https://example.com/api/paid");
    await Promise.resolve();
    await Promise.resolve();

    // Must display REAL amount ("1.5 XNO"), NOT spoofed "0.0001 XNO"
    const paragraphs = dom.body.findAll((el) => el.tagName === "P");
    expect(paragraphs.some((p) => p.textContent === `${rawToXno(realAmountRaw)} XNO`)).toBe(true);
    expect(paragraphs.some((p) => p.textContent.includes("0.0001"))).toBe(false);

    // Submit hash via manual form
    const input = dom.body.findAll((el) => el.tagName === "INPUT")[0];
    const form = dom.body.findAll((el) => el.tagName === "FORM")[0];
    input.value = "A".repeat(64);
    await form.onsubmit?.({ preventDefault: () => undefined });

    const res = await promise;
    expect(res.status).toBe(200);
    expect(dom.body.children).toHaveLength(0);

    // Already-expired challenge rejects cleanly without leaving modal or timers
    const expiredHeader = encodePaymentRequired({
      x402Version: 2,
      resource: { url: "https://example.com/api/paid" },
      accepts: [
        {
          scheme: "exact",
          network: "nano:mainnet",
          asset: "XNO",
          amount: "1000",
          payTo: MERCHANT,
          maxTimeoutSeconds: 120,
          extra: { expiresAt: Math.floor(Date.now() / 1000) - 10 },
        },
      ],
    });
    const expiredFetch = createNano402BrowserFetch({
      wsUrl: "wss://should-not-connect.example/ws",
      fetchImpl: async () =>
        new Response("pay", {
          status: 402,
          headers: { "PAYMENT-REQUIRED": expiredHeader },
        }),
    });
    await expect(expiredFetch("https://example.com/api/paid")).rejects.toThrow(
      /expired/i
    );
    expect(dom.body.children).toHaveLength(0);

    // Terminal error disables verifyBtn and keeps it disabled after finally!
    let termCall = 0;
    const termFetch = createNano402BrowserFetch({
      fetchImpl: async () => {
        termCall += 1;
        if (termCall === 1) {
          return new Response("pay", {
            status: 402,
            headers: { "PAYMENT-REQUIRED": prHeader },
          });
        }
        return new Response(
          JSON.stringify({ error: "Expired", code: "CHALLENGE_EXPIRED" }),
          { status: 402 }
        );
      },
    });
    const termPromise = termFetch("https://example.com/api/paid");
    await Promise.resolve();
    await Promise.resolve();
    const termInput = dom.body.findAll((el) => el.tagName === "INPUT")[0];
    const termForm = dom.body.findAll((el) => el.tagName === "FORM")[0];
    const termBtn = dom.body.findAll(
      (el) => el.tagName === "BUTTON" && el.type === "submit"
    )[0];
    termInput.value = "B".repeat(64);
    await termForm.onsubmit?.({ preventDefault: () => undefined });
    expect(termBtn.disabled).toBe(true);
    dom.dispatchKey("Escape");
    await expect(termPromise).rejects.toThrow(/cancelled/i);

    // Escape key cancels modal
    call = 0;
    const cancelPromise = paidFetch("https://example.com/api/paid");
    await Promise.resolve();
    await Promise.resolve();
    dom.dispatchKey("Escape");
    await expect(cancelPromise).rejects.toThrow(/cancelled/i);
  });

  it("serves GET /demo, GET /nano402-widget.js, and hardened GET /api/qr", async () => {
    const env = {
      NANO_RPC_URL: "https://rpc.nano.to",
      MERCHANT_NANO_ADDRESS: MERCHANT,
      NANO402_LEDGER: {} as DurableObjectNamespace,
    };

    const demo = await app.request("/demo", {}, env);
    expect(demo.status).toBe(200);
    const html = await demo.text();
    expect(html).toContain("/nano402-widget.js");
    expect(html).toContain("/api/sessions/topup/intent");
    expect(html).toContain("WebNano Web Wallet");
    expect(html).toContain("v0.1.1");
    expect(html).toContain("\\?amount=\\d+");

    const widget = await app.request("/nano402-widget.js", {}, env);
    expect(widget.status).toBe(200);
    expect(widget.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const okQr = await app.request(
      `/api/qr?uri=${encodeURIComponent(`nano:${MERCHANT}?amount=1000`)}`,
      {},
      env
    );
    expect(okQr.status).toBe(200);
    expect(okQr.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(okQr.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await okQr.text()).toContain("<svg");

    // Rejects non-merchant address (blocks open-QR phishing abuse)
    const foreignQr = await app.request(
      `/api/qr?uri=${encodeURIComponent(`nano:${OTHER}?amount=1000`)}`,
      {},
      env
    );
    expect(foreignQr.status).toBe(400);

    // Rejects bad checksum
    const badChecksumQr = await app.request(
      `/api/qr?uri=${encodeURIComponent(`nano:nano_3${"1".repeat(59)}?amount=1000`)}`,
      {},
      env
    );
    expect(badChecksumQr.status).toBe(400);

    // Rejects arbitrary URL
    const evilQr = await app.request(
      `/api/qr?uri=${encodeURIComponent("https://evil.example")}`,
      {},
      env
    );
    expect(evilQr.status).toBe(400);

    // Fails closed (500) when MERCHANT_NANO_ADDRESS is missing/invalid
    const misconfigQr = await app.request(
      `/api/qr?uri=${encodeURIComponent(`nano:${MERCHANT}?amount=1000`)}`,
      {},
      { ...env, MERCHANT_NANO_ADDRESS: "nano_invalid" }
    );
    expect(misconfigQr.status).toBe(500);
  });

  it("supports content negotiation on /, /api manifest, pre-payment wall validation, and isolated sandbox flows", async () => {
    const ledgers = new Map<string, Nano402Ledger>();
    const ns = {
      idFromName: (name: string) => ({ name } as unknown as DurableObjectId),
      get: (id: DurableObjectId) => {
        const key = (id as unknown as { name: string }).name;
        let ledger = ledgers.get(key);
        if (!ledger) {
          ledger = new Nano402Ledger(createFakeDurableObjectState().state);
          ledgers.set(key, ledger);
        }
        return {
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            ledger!.fetch(new Request(input, init)),
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    const env = {
      NANO_RPC_URL: "https://rpc.nano.to",
      MERCHANT_NANO_ADDRESS: MERCHANT,
      SESSION_SECRET: "test-session-secret-32-bytes-long!!",
      NANO402_LEDGER: ns,
    };

    // Content negotiation on / and /api
    const htmlHome = await app.request(
      "/",
      { headers: { Accept: "text/html,application/xhtml+xml" } },
      env
    );
    expect(htmlHome.status).toBe(200);
    expect(htmlHome.headers.get("Content-Type")).toContain("text/html");
    expect(htmlHome.headers.get("X-Frame-Options")).toBe("DENY");
    expect(htmlHome.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await htmlHome.text()).toContain("Simulated Sandbox");

    const jsonHome = await app.request(
      "/",
      { headers: { Accept: "application/json" } },
      env
    );
    expect(jsonHome.status).toBe(200);
    const manifest = (await jsonHome.json()) as { endpoints: Record<string, string> };
    expect(manifest.endpoints.wall).toContain("/api/wall");
    expect(manifest.endpoints.sandboxPaid).toContain("/api/sandbox/paid");

    const apiManifest = await app.request("/api", {}, env);
    expect(apiManifest.status).toBe(200);

    // Pre-payment validation rejects bad wall input with 400 BEFORE 402
    const badWallEmpty = await app.request(
      "/api/wall",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "   " }),
      },
      env
    );
    expect(badWallEmpty.status).toBe(400);

    const badWallLong = await app.request(
      "/api/wall",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "a".repeat(141) }),
      },
      env
    );
    expect(badWallLong.status).toBe(400);

    const merchantPubKeyHex = bytesToHex(nanoAddressToPublicKey(MERCHANT)!, true);
    let blockSeq = 1;
    const makeSandboxBlock = (amountRaw: string) => {
      const hexSeq = (blockSeq++).toString(16).padStart(64, "0").toUpperCase();
      return {
        type: "state" as const,
        account: OTHER,
        previous: hexSeq,
        representative: OTHER,
        balance: (SANDBOX_INITIAL_BALANCE_RAW - BigInt(amountRaw)).toString(),
        link: merchantPubKeyHex,
        signature: hexSeq.repeat(2),
        work: "0000000000000000",
      };
    };

    // Sandbox GET /api/sandbox/paid full x402 v2 flow
    const s402 = await app.request("/api/sandbox/paid", {}, env);
    expect(s402.status).toBe(402);
    const pr = decodePaymentRequired(s402.headers.get("PAYMENT-REQUIRED")!);
    expect(pr.ok).toBe(true);
    if (!pr.ok) return;
    expect(pr.value.accepts[0].network).toBe("nano:test");

    const sPaid = await app.request(
      "/api/sandbox/paid",
      {
        headers: {
          "PAYMENT-SIGNATURE": encodeBase64Json({
            x402Version: 2,
            accepted: pr.value.accepts[0],
            payload: {
              block: makeSandboxBlock(pr.value.accepts[0].amount),
              challengeId: pr.value.accepts[0].extra?.challengeId,
            },
            resource: pr.value.resource,
          }),
        },
      },
      env
    );
    expect(sPaid.status).toBe(200);
    expect(((await sPaid.json()) as { mode: string }).mode).toBe("sandbox");

    // Sandbox POST /api/sandbox/wall full x402 v2 flow (isolated from live wall)
    const w402 = await app.request(
      "/api/sandbox/wall",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ author: "Tester", text: "Hello sandbox!" }),
      },
      env
    );
    expect(w402.status).toBe(402);
    const wPr = decodePaymentRequired(w402.headers.get("PAYMENT-REQUIRED")!);
    expect(wPr.ok).toBe(true);
    if (!wPr.ok) return;

    const wPosted = await app.request(
      "/api/sandbox/wall",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "PAYMENT-SIGNATURE": encodeBase64Json({
            x402Version: 2,
            accepted: wPr.value.accepts[0],
            payload: {
              block: makeSandboxBlock(wPr.value.accepts[0].amount),
              challengeId: wPr.value.accepts[0].extra?.challengeId,
            },
            resource: wPr.value.resource,
          }),
        },
        body: JSON.stringify({ author: "Tester", text: "Hello sandbox!" }),
      },
      env
    );
    expect(wPosted.status).toBe(201);

    const sandboxWallList = (await (
      await app.request("/api/sandbox/wall", {}, env)
    ).json()) as { messages: Array<{ text: string }> };
    expect(sandboxWallList.messages).toHaveLength(1);
    expect(sandboxWallList.messages[0].text).toBe("Hello sandbox!");

    // Live wall MUST still be empty (separate DO instance)
    const liveWallList = (await (
      await app.request("/api/wall", {}, env)
    ).json()) as { messages: Array<{ text: string }> };
    expect(liveWallList.messages).toHaveLength(0);

    // Sandbox session top-up & cryptographic isolation from live routes
    const intentRes = await app.request(
      "/api/sandbox/sessions/topup/intent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountXno: "0.0003" }),
      },
      env
    );
    expect(intentRes.status).toBe(200);
    const intent = (await intentRes.json()) as {
      intentToken: string;
      amountRaw: string;
      network: string;
    };
    expect(intent.network).toBe("nano:test");

    const topupRes = await app.request(
      "/api/sandbox/sessions/topup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          block: makeSandboxBlock(intent.amountRaw),
          intentToken: intent.intentToken,
        }),
      },
      env
    );
    expect(topupRes.status).toBe(200);
    const topup = (await topupRes.json()) as { token: string; balanceRaw: string };
    expect(topup.token).toBeTruthy();

    // Works on sandbox /paid
    const meteredSandbox = await app.request(
      "/api/sandbox/paid",
      { headers: { Authorization: `Bearer ${topup.token}` } },
      env
    );
    expect(meteredSandbox.status).toBe(200);
    expect(meteredSandbox.headers.get("X-Nano402-Balance-Raw")).toBeTruthy();

    // CRITICAL: Sandbox Bearer token MUST be rejected by live /api/sessions/balance and live /api/paid!
    const liveBalWithSandboxTok = await app.request(
      "/api/sessions/balance",
      { headers: { Authorization: `Bearer ${topup.token}` } },
      env
    );
    expect(liveBalWithSandboxTok.status).toBe(401);

    const livePaidWithSandboxTok = await app.request(
      "/api/paid",
      { headers: { Authorization: `Bearer ${topup.token}` } },
      env
    );
    expect(livePaidWithSandboxTok.status).toBe(402);
  });

  it("supports GET /api/check-payment across receivable, self-send, and receive blocks", async () => {
    const ledger = new Nano402Ledger(createFakeDurableObjectState().state);
    const ns = {
      idFromName: () => ({} as DurableObjectId),
      get: () =>
        ({
          fetch: (input: RequestInfo | URL, init?: RequestInit) =>
            ledger.fetch(new Request(input, init)),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;

    const env = {
      NANO_RPC_URL: "https://rpc.mock.test",
      MERCHANT_NANO_ADDRESS: MERCHANT,
      SESSION_SECRET: "check-payment-secret-32-bytes!!!!",
      NANO402_LEDGER: ns,
    };

    // Rejects invalid amount with 400
    expect(
      (await app.request("/api/check-payment?amount=abc", {}, env)).status
    ).toBe(400);
    expect(
      (await app.request("/api/check-payment?amount=0", {}, env)).status
    ).toBe(400);

    const origFetch = globalThis.fetch;
    const targetAmount = "147000000000000000000000000";
    const staleRecHash = "9".repeat(64);
    const sendHashRec = "1".repeat(64);
    const sendHashSelf = "2".repeat(64);
    const receiveHash = "3".repeat(64);
    const sendHashLinked = "4".repeat(64);
    let scenario: "receivable" | "self" | "receive" = "receivable";
    const nowSec = Math.floor(Date.now() / 1000);

    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        action?: string;
        hash?: string;
      };
      if (body.action === "receivable") {
        if (scenario === "receivable") {
          return new Response(
            JSON.stringify({
              blocks: {
                [staleRecHash]: { amount: targetAmount, source: OTHER },
                [sendHashRec]: { amount: targetAmount, source: OTHER },
              },
            })
          );
        }
        return new Response(JSON.stringify({ blocks: [] }));
      }
      if (body.action === "account_history") {
        if (scenario === "self") {
          return new Response(
            JSON.stringify({
              history: [
                {
                  type: "send",
                  account: MERCHANT,
                  amount: targetAmount,
                  local_timestamp: String(nowSec),
                  hash: sendHashSelf,
                },
              ],
            })
          );
        }
        return new Response(
          JSON.stringify({
            history: [
              {
                type: "receive",
                account: OTHER,
                amount: targetAmount,
                local_timestamp: String(nowSec),
                hash: receiveHash,
              },
            ],
          })
        );
      }
      if (body.action === "block_info" && body.hash === staleRecHash) {
        return new Response(
          JSON.stringify({ local_timestamp: String(nowSec - 3600) })
        );
      }
      if (body.action === "block_info" && body.hash === sendHashRec) {
        return new Response(
          JSON.stringify({ local_timestamp: String(nowSec) })
        );
      }
      if (body.action === "block_info" && body.hash === receiveHash) {
        return new Response(
          JSON.stringify({ contents: { link: sendHashLinked } })
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    }) as typeof fetch;

    try {
      // 1. Finds receivable send block
      const r1 = await app.request(
        `/api/check-payment?amount=${targetAmount}`,
        {},
        env
      );
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ found: true, hash: sendHashRec });

      // Claiming that block makes check-payment skip it
      await ledger.fetch(
        new Request("https://ledger/claim-block", {
          method: "POST",
          body: JSON.stringify({ hash: sendHashRec }),
        })
      );
      scenario = "self";
      const r2 = await app.request(
        `/api/check-payment?amount=${targetAmount}`,
        {},
        env
      );
      expect(await r2.json()).toEqual({ found: true, hash: sendHashSelf });

      // 3. Resolves receive block -> linked send block hash via block_info
      scenario = "receive";
      const r3 = await app.request(
        `/api/check-payment?amount=${targetAmount}`,
        {},
        env
      );
      expect(await r3.json()).toEqual({ found: true, hash: sendHashLinked });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("integrates with WebNano Web popup (origin/reqId checks and double-spend proof retry)", async () => {
    const dom = installMinimalDom();
    restoreDom = dom.restore;

    const msgListeners: Array<(evt: MessageEvent) => void> = [];
    let openCalls = 0;
    let openedUrl = "";
    const fakePopup = { closed: false };
    const prevWin = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      location: { origin: "https://demo.example" },
      addEventListener: (type: string, fn: (evt: MessageEvent) => void) => {
        if (type === "message") msgListeners.push(fn);
      },
      removeEventListener: (type: string, fn: (evt: MessageEvent) => void) => {
        const idx = msgListeners.indexOf(fn);
        if (idx >= 0) msgListeners.splice(idx, 1);
      },
      open: (url: string) => {
        openCalls += 1;
        openedUrl = url;
        return fakePopup;
      },
    };

    try {
      const prHeader = encodePaymentRequired({
        x402Version: 2,
        resource: { url: "https://demo.example/api/paid", description: "Item" },
        accepts: [
          {
            scheme: "exact",
            network: "nano:mainnet",
            asset: "XNO",
            amount: "10000000000000027951636102477",
            payTo: MERCHANT,
            maxTimeoutSeconds: 120,
            extra: {
              challengeId: "web-chal",
              expiresAt: Math.floor(Date.now() / 1000) + 120,
            },
          },
        ],
      });

      let calls = 0;
      const webFetch = createNano402BrowserFetch({
        webWalletUrl: "https://webnano-wallet.example",
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response("pay", {
              status: 402,
              headers: { "PAYMENT-REQUIRED": prHeader },
            });
          }
          if (calls === 2) {
            return new Response(JSON.stringify({ error: "Temporary 503" }), {
              status: 503,
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      const p = webFetch("https://demo.example/api/paid");
      await Promise.resolve();
      await Promise.resolve();

      const btn = dom.body.findAll(
        (el) =>
          el.tagName === "BUTTON" && el.textContent.includes("Pay with WebNano Web")
      )[0];
      expect(btn).toBeTruthy();

      btn.onclick?.({});
      expect(openCalls).toBe(1);
      const parsed = new URL(openedUrl);
      expect(parsed.searchParams.get("amountRaw")).toBe(
        "10000000000000027951636102477"
      );
      const reqId = parsed.searchParams.get("reqId")!;

      // Spoofed origin MUST be ignored
      for (const fn of [...msgListeners]) {
        fn({
          origin: "https://evil.example",
          data: { type: "webnano-pay-result", reqId, ok: true, hash: "A".repeat(64) },
        } as MessageEvent);
      }
      expect(calls).toBe(1);

      // Mismatched reqId MUST be ignored
      for (const fn of [...msgListeners]) {
        fn({
          origin: "https://webnano-wallet.example",
          source: fakePopup,
          data: { type: "webnano-pay-result", reqId: "wrong", ok: true, hash: "A".repeat(64) },
        } as unknown as MessageEvent);
      }
      expect(calls).toBe(1);

      // Mismatched evt.source MUST be ignored even with matching origin & reqId
      for (const fn of [...msgListeners]) {
        fn({
          origin: "https://webnano-wallet.example",
          source: { other: true },
          data: { type: "webnano-pay-result", reqId, ok: true, hash: "A".repeat(64) },
        } as unknown as MessageEvent);
      }
      expect(calls).toBe(1);

      // Manual hash input MUST stay enabled while WebNano Web popup is open (mobile fallback)
      const manualInput = dom.body.findAll((el) => el.tagName === "INPUT")[0];
      expect(manualInput.disabled).toBe(false);

      // Valid origin + source + matching reqId triggers verification (returns 503)
      for (const fn of [...msgListeners]) {
        fn({
          origin: "https://webnano-wallet.example",
          source: fakePopup,
          data: { type: "webnano-pay-result", reqId, ok: true, hash: "D".repeat(64) },
        } as unknown as MessageEvent);
      }
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toBe(2);
      expect(btn.textContent).toContain("Retry Verification");

      // Clicking retry MUST NOT reopen wallet popup (zero double-spend!)
      btn.onclick?.({});
      const finalRes = await p;
      expect(finalRes.status).toBe(200);
      expect(openCalls).toBe(1);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWin;
    }
  });

  it("integrates with window.nano (1-click button and autoPayWithWebNano)", async () => {
    const dom = installMinimalDom();
    restoreDom = dom.restore;

    const sentParams: Array<Record<string, unknown>> = [];
    const prevWin = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      nano: {
        isWebNano: true,
        async send(params: Record<string, unknown>) {
          sentParams.push(params);
          return { hash: "C".repeat(64) };
        },
      },
    };

    try {
      const prHeader = encodePaymentRequired({
        x402Version: 2,
        resource: { url: "https://example.com/api/paid", description: "Test item" },
        accepts: [
          {
            scheme: "exact",
            network: "nano:mainnet",
            asset: "XNO",
            amount: "100000",
            payTo: MERCHANT,
            maxTimeoutSeconds: 120,
            extra: {
              challengeId: "wn-chal",
              expiresAt: Math.floor(Date.now() / 1000) + 120,
            },
          },
        ],
      });

      // 1. autoPayWithWebNano pays in 0 clicks without opening modal
      let calls = 0;
      const autoFetch = createNano402BrowserFetch({
        autoPayWithWebNano: true,
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response("pay", {
              status: 402,
              headers: { "PAYMENT-REQUIRED": prHeader },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      const autoRes = await autoFetch("https://example.com/api/paid");
      expect(autoRes.status).toBe(200);
      expect(sentParams).toHaveLength(1);
      expect(sentParams[0]).toMatchObject({ to: MERCHANT, amountRaw: "100000" });
      expect(dom.body.children).toHaveLength(0);

      // 2. Modal shows "Pay with WebNano (1-Click)" button and submits hash on click
      calls = 0;
      const btnFetch = createNano402BrowserFetch({
        fetchImpl: async () => {
          calls += 1;
          if (calls === 1) {
            return new Response("pay", {
              status: 402,
              headers: { "PAYMENT-REQUIRED": prHeader },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      const p = btnFetch("https://example.com/api/paid");
      await Promise.resolve();
      await Promise.resolve();

      const wnBtn = dom.body.findAll(
        (el) => el.tagName === "BUTTON" && el.textContent.includes("WebNano")
      )[0];
      expect(wnBtn).toBeTruthy();
      await wnBtn.onclick?.({});
      expect((await p).status).toBe(200);
      expect(sentParams).toHaveLength(2);

      // 3. autoPayWithWebNano when send() succeeds on-chain but server returns 503:
      // MUST preserve proof and NEVER call webNano.send() a second time on retry!
      sentParams.length = 0;
      let retryCalls = 0;
      const seenPayloads: Array<{ hash?: string; block?: unknown }> = [];
      const preserveFetch = createNano402BrowserFetch({
        autoPayWithWebNano: true,
        fetchImpl: async (_input, init) => {
          retryCalls += 1;
          const sig = new Headers(init?.headers).get("PAYMENT-SIGNATURE");
          if (sig) {
            const parsed = JSON.parse(atob(sig)) as {
              payload: { hash?: string; block?: unknown };
            };
            seenPayloads.push(parsed.payload);
          }
          if (retryCalls === 1) {
            return new Response("pay", {
              status: 402,
              headers: { "PAYMENT-REQUIRED": prHeader },
            });
          }
          if (retryCalls === 2) {
            return new Response(JSON.stringify({ error: "RPC temporarily down" }), {
              status: 503,
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      const preservePromise = preserveFetch("https://example.com/api/paid");
      await new Promise((r) => setTimeout(r, 10));

      expect(sentParams).toHaveLength(1);
      const retryBtn = dom.body.findAll(
        (el) =>
          el.tagName === "BUTTON" && el.textContent.includes("Retry Verification")
      )[0];
      expect(retryBtn).toBeTruthy();
      await retryBtn.onclick?.({});
      expect((await preservePromise).status).toBe(200);
      // CRITICAL: STILL only 1 on-chain send!
      expect(sentParams).toHaveLength(1);
      expect(seenPayloads[1].hash).toBe("C".repeat(64));

      // 4. autoPayWithWebNano rejects expired challenge BEFORE calling webNano.send()
      sentParams.length = 0;
      const expHeader = encodePaymentRequired({
        x402Version: 2,
        resource: { url: "https://example.com/api/paid" },
        accepts: [
          {
            scheme: "exact",
            network: "nano:mainnet",
            asset: "XNO",
            amount: "100000",
            payTo: MERCHANT,
            maxTimeoutSeconds: 120,
            extra: { expiresAt: Math.floor(Date.now() / 1000) - 10 },
          },
        ],
      });
      const expFetch = createNano402BrowserFetch({
        autoPayWithWebNano: true,
        fetchImpl: async () =>
          new Response("pay", {
            status: 402,
            headers: { "PAYMENT-REQUIRED": expHeader },
          }),
      });
      await expect(expFetch("https://example.com/api/paid")).rejects.toThrow(
        /expired/i
      );
      expect(sentParams).toHaveLength(0);

      // 5. autoPayWithWebNano does NOT trigger WebNano for nano:test challenges
      const testHeader = encodePaymentRequired({
        x402Version: 2,
        resource: { url: "https://example.com/api/paid" },
        accepts: [
          {
            scheme: "exact",
            network: "nano:test",
            asset: "XNO",
            amount: "100000",
            payTo: MERCHANT,
            maxTimeoutSeconds: 120,
            extra: { expiresAt: Math.floor(Date.now() / 1000) + 120 },
          },
        ],
      });
      const testFetch = createNano402BrowserFetch({
        autoPayWithWebNano: true,
        fetchImpl: async () =>
          new Response("pay", {
            status: 402,
            headers: { "PAYMENT-REQUIRED": testHeader },
          }),
      });
      const testPromise = testFetch("https://example.com/api/paid");
      await Promise.resolve();
      await Promise.resolve();
      expect(sentParams).toHaveLength(0);
      expect(
        dom.body.findAll(
          (el) => el.tagName === "BUTTON" && el.textContent.includes("WebNano")
        )
      ).toHaveLength(0);
      dom.dispatchKey("Escape");
      await expect(testPromise).rejects.toThrow(/cancelled/i);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWin;
    }
  });
});
