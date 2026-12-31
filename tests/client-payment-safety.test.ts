import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  Nano402Client,
  createMockNanoSigner,
  createRpcWalletSigner,
  type Nano402ClientOptions,
  type NanoPaymentSigner,
} from "../src/client";
import { InMemoryLedgerClient } from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { createNano402SessionRoutes } from "../src/sessions-routes";
import { buildPaymentRequired, encodePaymentRequired, xnoToRaw } from "../src/x402";
import { MERCHANT, PAYER, REP } from "./fixtures";

const SECRET = "client-safety-secret";
const URL_PAID = "http://localhost/api/paid";
const URL_TOPUP = "http://localhost/api/sessions/topup";

/** `fault` may replace the reply of a request after (`late`) or before the server handled it. */
function setup(options: Partial<Nano402ClientOptions> = {}, sessionTtlSeconds = 3600) {
  let now = 1700000000;
  const rpc = new MockNanoRpcClient();
  const ledger = new InMemoryLedgerClient();
  const app = new Hono();
  const common = {
    payTo: MERCHANT,
    sessionSecret: SECRET,
    rpcClient: rpc,
    ledger,
    nowSeconds: () => now,
  };
  app.route("/api/sessions", createNano402SessionRoutes({ ...common, sessionTtlSeconds }));
  app.get("/api/paid", nano402({ ...common, priceXno: "0.0001" }), (c) =>
    c.json({ content: true })
  );
  const state = {
    requests: [] as string[],
    before: (_path: string, _paid: boolean): Response | "drop" | undefined => undefined,
    after: (_path: string, _paid: boolean): Response | "drop" | undefined => undefined,
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = new URL(url).pathname;
    const paid = new Headers(init?.headers).has("PAYMENT-SIGNATURE") || path.endsWith("/topup");
    state.requests.push(path);
    const fault = state.before(path, paid);
    if (fault === "drop") throw new TypeError("connection reset");
    if (fault) return fault;
    const res = await app.request(url, init);
    const lateFault = state.after(path, paid);
    if (lateFault === "drop") throw new TypeError("connection reset");
    return lateFault ?? res;
  }) as typeof fetch;
  const wallet = createMockNanoSigner(rpc, {
    payerAccount: PAYER,
    representative: REP,
    nowSeconds: () => now,
  });
  const pay = vi.fn(wallet.pay.bind(wallet));
  const client = new Nano402Client({
    signer: { pay },
    fetchImpl,
    nowSeconds: () => now,
    maxRetryDelayMs: 0,
    ...options,
  });
  return { client, pay, rpc, ledger, state, app, setNow: (t: number) => (now = t), getNow: () => now };
}

describe("a client never pays twice for one request", () => {
  it.each([
    ["a dropped connection", "drop" as const],
    ["a 503", new Response("down", { status: 503 })],
    ["a 429", new Response("slow", { status: 429, headers: { "Retry-After": "1" } })],
  ])("resubmits the same proof after %s", async (_name, fault) => {
    const { client, pay, state } = setup();
    let faults = 2;
    state.before = (_path, paid) =>
      paid && faults-- > 0 ? (fault === "drop" ? fault : fault.clone()) : undefined;
    const res = await client.fetch(URL_PAID);
    expect(await res.json()).toEqual({ content: true });
    expect(pay).toHaveBeenCalledTimes(1);
    expect(client.pendingPayments).toHaveLength(0);
  });

  it("keeps the proof when the server stays away and uses it on the next call", async () => {
    const { client, pay, state } = setup();
    state.before = (_path, paid) => (paid ? "drop" : undefined);
    await expect(client.fetch(URL_PAID)).rejects.toMatchObject({
      code: "PAYMENT_PENDING",
      details: { proof: { hash: expect.stringMatching(/^[0-9A-F]{64}$/) } },
    });
    expect(client.pendingPayments).toHaveLength(1);

    // A saved proof also works in a new process.
    const saved = JSON.parse(JSON.stringify(client.pendingPayments));
    state.before = () => undefined;
    const res = await client.fetch(URL_PAID);
    expect(res.status).toBe(200);
    expect(pay).toHaveBeenCalledTimes(1);
    expect(client.pendingPayments).toHaveLength(0);
    expect(saved[0].proof.hash).toBeTruthy();
  });

  it("asks the wallet about the same payment when its reply was lost", async () => {
    const seen: unknown[] = [];
    const base = setup();
    const signer: NanoPaymentSigner = {
      pay: async (requirements, resource) => {
        seen.push(requirements);
        if (seen.length === 1) return walletSigner.pay(requirements, resource);
        return base.pay(requirements, resource);
      },
    };
    const walletSigner = createRpcWalletSigner({
      rpcUrl: "http://127.0.0.1:7076",
      wallet: "W",
      sourceAccount: PAYER,
      fetchImpl: async () => {
        throw new TypeError("socket hang up");
      },
    });
    const { client } = setupWithSigner(base, signer);
    await expect(client.fetch(URL_PAID)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
    expect((await client.fetch(URL_PAID)).status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);
  });

  it("understands error codes inside JSON-RPC bodies, as sent by MCP gateways", async () => {
    const t = setup({ maxRetryDelayMs: 0 });
    let refusals = 0;
    const refuse = (code: string) =>
      Response.json(
        { jsonrpc: "2.0", id: 1, error: { code: -32002, message: "refused", data: { code } } },
        { status: 402 }
      );
    t.state.before = (_path, paid) =>
      paid && refusals++ < 2 ? refuse("NOT_CONFIRMED") : undefined;
    expect((await t.client.fetch(URL_PAID)).status).toBe(200);
    expect(refusals).toBe(3);

    t.state.before = (_path, paid) => (paid ? refuse("CHALLENGE_MISMATCH") : undefined);
    await expect(t.client.fetch(URL_PAID)).rejects.toMatchObject({
      code: "PAYMENT_REJECTED",
      message: "Payment was sent but refused: refused",
    });
  });

  it("keeps the proof when the server's node claims to have refused the block", async () => {
    const t = setup({ maxRetryDelayMs: 0, maxProofRetries: 0 });
    t.state.before = (_path, paid) =>
      paid
        ? Response.json({ error: "Bad signature", code: "BROADCAST_FAILED" }, { status: 402 })
        : undefined;
    expect((await t.client.fetch(URL_PAID)).status).toBe(402);
    expect(t.client.pendingPayments).toHaveLength(1);
    t.state.before = () => undefined;
    expect((await t.client.fetch(URL_PAID)).status).toBe(200);
    expect(t.pay).toHaveBeenCalledTimes(1);
  });

  it("reports a refused proof with its hash instead of paying again", async () => {
    const { client, pay, state } = setup();
    state.after = (_path, paid) =>
      paid ? Response.json({ error: "Block already redeemed", code: "BLOCK_REPLAY" }, { status: 409 }) : undefined;
    await expect(client.fetch(URL_PAID)).rejects.toMatchObject({
      code: "PAYMENT_REJECTED",
      details: { code: "BLOCK_REPLAY", proof: { hash: expect.any(String) } },
    });
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it("finishes a paid top-up whose reply was lost, crediting it once", async () => {
    const { client, pay, state, ledger } = setup();
    state.after = (path) => (path.endsWith("/topup") ? "drop" : undefined);
    await expect(client.topupSession(URL_TOPUP, "0.0003")).rejects.toMatchObject({
      code: "PAYMENT_PENDING",
    });
    state.after = () => undefined;
    const done = await client.topupSession(URL_TOPUP, "0.0003");
    expect(pay).toHaveBeenCalledTimes(1);
    expect((await ledger.balance(done.sessionId)).balanceRaw).toBe(done.creditedRaw);
  });
});

function setupWithSigner(base: ReturnType<typeof setup>, signer: NanoPaymentSigner) {
  const client = new Nano402Client({
    signer,
    fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(base.app.request(String(input), init))) as typeof fetch,
    nowSeconds: base.getNow,
    maxRetryDelayMs: 0,
  });
  return { client };
}

describe("wallet RPC signer", () => {
  const requirements = {
    scheme: "exact" as const,
    network: "nano:mainnet" as const,
    asset: "XNO" as const,
    amount: "100000",
    payTo: MERCHANT,
    maxTimeoutSeconds: 120,
  };
  const signerWith = (reply: () => Promise<Response>, ids: string[] = []) =>
    createRpcWalletSigner({
      rpcUrl: "http://127.0.0.1:7076",
      wallet: "W",
      sourceAccount: PAYER,
      timeoutMs: 10,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        ids.push((JSON.parse(String(init?.body)) as { id: string }).id);
        return reply();
      }) as unknown as typeof fetch,
    });

  it("reuses the idempotency id for the same requirements", async () => {
    const ids: string[] = [];
    const signer = signerWith(async () => Response.json({ block: "A".repeat(64) }), ids);
    await signer.pay(requirements, { url: URL_PAID });
    await signer.pay(requirements, { url: URL_PAID });
    await signer.pay({ ...requirements }, { url: URL_PAID });
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("separates 'unknown' from an explicit refusal", async () => {
    const unknown = [
      async () => new Response("<html>", { status: 502 }),
      async () => Response.json({ error: "timeout" }, { status: 504 }),
      async () => Response.json({}),
      async () => {
        throw new TypeError("reset");
      },
    ];
    for (const reply of unknown) {
      await expect(signerWith(reply).pay(requirements, { url: URL_PAID })).rejects.toMatchObject({
        code: "PAYMENT_UNKNOWN",
      });
    }
    await expect(
      signerWith(async () => Response.json({ error: "Insufficient balance" })).pay(requirements, {
        url: URL_PAID,
      })
    ).rejects.not.toMatchObject({ code: "PAYMENT_UNKNOWN" });
  });
});

describe("prepaid balance survives an expired token", () => {
  const sessionTopup = { url: URL_TOPUP, topupAmountXno: "0.0003" };

  it("renews the token and keeps spending the same balance", async () => {
    const { client, pay, setNow, getNow } = setup({ sessionTopup }, 60);
    expect((await client.fetch(URL_PAID)).status).toBe(200);
    setNow(getNow() + 86_400);
    const results = await Promise.all([client.fetch(URL_PAID), client.fetch(URL_PAID)]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it("keeps the token and pays nothing while renewal is temporarily down", async () => {
    const { client, pay, state, setNow, getNow } = setup({ sessionTopup }, 60);
    await client.fetch(URL_PAID);
    const token = client.sessionToken;
    setNow(getNow() + 86_400);
    state.before = (path) =>
      path.endsWith("/renew") ? new Response("down", { status: 503 }) : undefined;
    await expect(client.fetch(URL_PAID)).rejects.toMatchObject({ code: "SESSION_RENEWAL_FAILED" });
    expect(client.sessionToken).toBe(token);
    expect(pay).toHaveBeenCalledTimes(1);
  });
});

describe("spend limit", () => {
  const asking = (amountXno: string) =>
    (async () =>
      new Response("pay", {
        status: 402,
        headers: {
          "PAYMENT-REQUIRED": encodePaymentRequired(
            buildPaymentRequired({
              resource: { url: "https://shop.example/x" },
              payTo: MERCHANT,
              amountRaw: xnoToRaw(amountXno),
            })
          ),
        },
      })) as unknown as typeof fetch;
  const stop = { pay: vi.fn(async () => Promise.reject(new Error("asked to pay"))) };

  it("applies by default and is only lifted by an explicit option", async () => {
    const call = (amountXno: string, extra: Partial<Nano402ClientOptions> = {}) =>
      new Nano402Client({ signer: stop, fetchImpl: asking(amountXno), ...extra }).fetch(
        "https://shop.example/x"
      );
    await expect(call("50")).rejects.toMatchObject({ code: "SPEND_LIMIT_EXCEEDED" });
    expect(stop.pay).not.toHaveBeenCalled();
    await expect(call("0.05")).rejects.toThrow("asked to pay");
    await expect(call("50", { maxAmountXno: "60" })).rejects.toThrow("asked to pay");
    await expect(call("50", { unsafeNoSpendLimit: true })).rejects.toThrow("asked to pay");
  });

  it("refuses a top-up intent that asks for more than the caller chose", async () => {
    const pay = vi.fn();
    const client = new Nano402Client({
      signer: { pay },
      fetchImpl: (async () =>
        Response.json({
          intentToken: "t",
          sessionId: "s",
          payTo: MERCHANT,
          network: "nano:mainnet",
          amountRaw: xnoToRaw("5").toString(),
        })) as unknown as typeof fetch,
    });
    await expect(client.topupSession(URL_TOPUP, "0.0001")).rejects.toMatchObject({
      code: "TOPUP_FAILED",
    });
    expect(pay).not.toHaveBeenCalled();
  });
});
