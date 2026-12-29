import { describe, it, expect, afterEach } from "vitest";
import app from "../src/index";
import { createNano402BrowserFetch, renderPaymentQrSvg } from "../src/widget";
import { encodePaymentRequired, rawToXno, xnoToRaw } from "../src/x402";
import { MERCHANT, OTHER } from "./fixtures";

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
});
