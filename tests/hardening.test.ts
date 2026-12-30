import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expressNano402 } from "../src/adapters/express";
import app from "../src/index";
import {
  InMemoryLedgerClient,
  Nano402Ledger,
  createDurableObjectLedgerClient,
} from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { createNano402BrowserFetch } from "../src/widget";
import { buildPaymentRequired, encodePaymentRequired, xnoToRaw } from "../src/x402";
import {
  MERCHANT,
  createFakeDurableObjectState,
  createFakeLedgerNamespace,
} from "./fixtures";

const PLACEHOLDER = "change-me-to-a-long-random-secret";

describe("input limits", () => {
  it("refuses a huge amountXno at once", () => {
    const huge = "9".repeat(5_000_000);
    const start = performance.now();
    expect(() => xnoToRaw(huge)).toThrow();
    expect(performance.now() - start).toBeLessThan(100);
    expect(() => xnoToRaw("340282367")).toThrow();
    expect(xnoToRaw("133248297")).toBe(133248297n * 10n ** 30n);
  });
});

describe("example secret", () => {
  it("is refused by the worker, the middleware and the Express adapter", async () => {
    const env = {
      NANO_RPC_URL: "https://rpc.mock.test",
      MERCHANT_NANO_ADDRESS: MERCHANT,
      SESSION_SECRET: PLACEHOLDER,
      NANO402_LEDGER: createFakeLedgerNamespace(),
    };
    for (const path of ["/api/paid", "/api/sessions/topup/intent"]) {
      const method = path.endsWith("intent") ? "POST" : "GET";
      expect((await app.request(path, { method }, env)).status).toBe(500);
    }
    const own = new Hono();
    own.use(
      "/x",
      nano402({
        priceXno: "0.0001",
        payTo: MERCHANT,
        sessionSecret: PLACEHOLDER,
        rpcClient: new MockNanoRpcClient(),
        ledger: new InMemoryLedgerClient(),
      })
    );
    expect((await own.request("/x")).status).toBe(500);
    expect(() =>
      expressNano402({ payTo: MERCHANT, priceXno: "0.0001", sessionSecret: PLACEHOLDER })
    ).toThrow();
  });
});

describe("Express defaults", () => {
  it("warns that the built-in ledger forgets redeemed payments on restart", async () => {
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fresh = await import("../src/adapters/express");
    fresh.expressNano402({ payTo: MERCHANT, priceXno: "0.0001" });
    fresh.expressNano402({ payTo: MERCHANT, priceXno: "0.0001" });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("ledger clean-up", () => {
  it("reads storage in bounded pages and still reaches every expired record", async () => {
    const { state, store } = createFakeDurableObjectState();
    const list = state.storage.list.bind(state.storage);
    const limits: Array<number | undefined> = [];
    (state.storage as { list: unknown }).list = (options?: { limit?: number }) => {
      limits.push(options?.limit);
      return list(options as never);
    };
    const ledger = new Nano402Ledger(state);
    const client = createDurableObjectLedgerClient({
      idFromName: () => "x",
      get: () => ({ fetch: (u: string, i?: RequestInit) => ledger.fetch(new Request(u, i)) }),
    } as unknown as DurableObjectNamespace);
    for (let i = 0; i < 300; i++) {
      await client.issueChallenge({
        challengeId: `c${i}`,
        resource: "GET /",
        payTo: MERCHANT,
        amountRaw: "1",
        network: "nano:mainnet",
        ttlSeconds: 10,
        nowSeconds: Math.floor(Date.now() / 1000) - 1000,
      });
    }
    await ledger.alarm();
    expect([...store.keys()].filter((k) => k.startsWith("challenge:"))).toHaveLength(0);
    expect(limits.length).toBeGreaterThan(1);
    expect(limits.every((limit) => typeof limit === "number" && limit <= 128)).toBe(true);
  });
});

describe("payment modal", () => {
  class El {
    style: Record<string, string> = {};
    children: El[] = [];
    textContent = "";
    src = "";
    href = "";
    value = "";
    disabled = false;
    onclick: ((e: unknown) => unknown) | null = null;
    constructor(readonly tagName: string) {}
    setAttribute() {}
    remove() {}
    appendChild(child: El) {
      this.children.push(child);
      return child;
    }
    all(): El[] {
      return [this, ...this.children.flatMap((c) => c.all())];
    }
  }
  const globals = globalThis as Record<string, unknown>;
  const original = { document: globals.document, window: globals.window };
  afterEach(() => Object.assign(globals, original));

  async function open(network: "nano:mainnet" | "nano:test", options = {}) {
    const body = new El("body");
    const messages: Array<(e: unknown) => void> = [];
    globals.document = {
      body,
      createElement: (tag: string) => new El(tag),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    globals.window = {
      location: { origin: "https://demo.example" },
      addEventListener: (type: string, fn: (e: unknown) => void) =>
        void (type === "message" && messages.push(fn)),
      removeEventListener: () => undefined,
      open: () => ({ closed: false }),
    };
    const header = encodePaymentRequired(
      buildPaymentRequired({
        resource: { url: "https://demo.example/x" },
        payTo: MERCHANT,
        amountRaw: "100000000000000123456789012",
        network,
        challengeId: "chal",
        expiresAt: Math.floor(Date.now() / 1000) + 120,
      })
    );
    const calls: string[] = [];
    void createNano402BrowserFetch({
      webWalletUrl: "https://wallet.example",
      ...options,
      fetchImpl: (async (url: string) => {
        calls.push(url);
        return new Response("pay", { status: 402, headers: { "PAYMENT-REQUIRED": header } });
      }) as unknown as typeof fetch,
    })("https://demo.example/x").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
    return { elements: body.all(), messages, calls };
  }

  it("shows the exact raw amount to copy on mainnet", async () => {
    const { elements } = await open("nano:mainnet");
    const text = elements.map((e) => e.textContent).join("\n");
    expect(text).toContain("Copy Raw Amount");
    expect(text).toContain("100000000000000123456789012");
    expect(elements.some((e) => e.href.includes("amount=100000000000000123456789012"))).toBe(true);
  });

  it("offers nothing that sends real money for a test network", async () => {
    const { elements } = await open("nano:test");
    expect(elements.some((e) => e.src.startsWith("data:image") || e.href.startsWith("nano:"))).toBe(
      false
    );
    expect(elements.map((e) => e.textContent).join("\n")).toContain("Do not send real XNO");
  });

  it("ignores a wallet result that arrives before the wallet window is known", async () => {
    const { messages, calls, elements } = await open("nano:mainnet");
    (globals.window as { open: unknown }).open = (url: string) => {
      for (const fn of messages) {
        fn({
          origin: "https://wallet.example",
          source: { other: true },
          data: {
            type: "webnano-pay-result",
            reqId: new URL(url).searchParams.get("reqId"),
            ok: true,
            hash: "A".repeat(64),
          },
        });
      }
      return { closed: false };
    };
    elements.find((e) => e.textContent.includes("WebNano Web"))!.onclick!({});
    await new Promise((r) => setTimeout(r, 0));
    expect(messages).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});
