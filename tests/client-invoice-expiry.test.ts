import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { createNano402BrowserFetch } from "../src/widget";
import {
  buildPaymentRequired,
  encodePaymentRequired,
  xnoToRaw,
  type PaymentRequirements,
} from "../src/x402";
import { MERCHANT, PAYER, REP, seedPayment } from "./fixtures";

const SECRET = "client-invoice-expiry-suite";
const PAID = "http://localhost/api/paid";
const TOPUP = "http://localhost/api/sessions/topup";
const START = 1700000000;

/** A wallet node that sends for real but loses its first replies. */
function flakyWallet(rpc: MockNanoRpcClient, getNow: () => number) {
  const sent = new Map<string, { hash: string; amount: string }>();
  type Mode = "ok" | "lose-reply" | "swallow" | "refuse-connection";
  const state = { mode: "lose-reply" as Mode | { status: number; error: string } };
  const failure = (code?: string) =>
    Object.assign(new TypeError("fetch failed"), { cause: { code: code ?? "ECONNRESET" } });
  const signer = createRpcWalletSigner({
    rpcUrl: "http://127.0.0.1:7076",
    wallet: "W",
    sourceAccount: PAYER,
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { action: string; id: string; amount: string };
      if (state.mode === "refuse-connection") throw failure("ECONNREFUSED");
      if (state.mode === "swallow") throw failure();
      if (typeof state.mode === "object") {
        return Response.json({ error: state.mode.error }, { status: state.mode.status });
      }
      if (body.action === "account_history") {
        return Response.json({
          history: [...sent.values()].map((s) => ({ type: "send", account: MERCHANT, ...s })),
        });
      }
      if (!sent.has(body.id)) {
        const { hash } = seedPayment(rpc, body.amount, { local_timestamp: String(getNow()) });
        sent.set(body.id, { hash, amount: body.amount });
      }
      if (state.mode === "lose-reply") throw failure();
      return Response.json({ block: sent.get(body.id)!.hash });
    }) as unknown as typeof fetch,
  });
  return { signer, sent, state };
}

/** `clientLag`: how many seconds the client's clock is behind the server's. */
function setup(options: Partial<Nano402ClientOptions> = {}, clientLag = 0, sessionTtlSeconds = 3600) {
  let now = START;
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
  app.get("/api/paid", nano402({ ...common, priceXno: "0.0001" }), (c) => c.json({ ok: true }));
  const wallet = flakyWallet(rpc, () => now);
  const pay = vi.fn(wallet.signer.pay.bind(wallet.signer));
  const client = new Nano402Client({
    signer: { pay, lookup: wallet.signer.lookup?.bind(wallet.signer) },
    fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) =>
      Promise.resolve(app.request(String(input), init))) as typeof fetch,
    nowSeconds: () => now - clientLag,
    maxRetryDelayMs: 0,
    ...options,
  });
  return { client, wallet, pay, ledger, app, tick: (seconds: number) => (now += seconds) };
}

const requests = {
  "a paid request": (client: Nano402Client) => client.fetch(PAID).then((r) => r.status),
  "a session top-up": (client: Nano402Client) =>
    client.topupSession(TOPUP, "0.0003").then(() => 200),
};
const urls = { "a paid request": PAID, "a session top-up": TOPUP };

describe.each(["a paid request", "a session top-up"] as const)(
  "%s whose payment has an unknown outcome",
  (kind) => {
    const call = requests[kind];

    it("is never paid after the invoice expired", async () => {
      const t = setup();
      t.wallet.state.mode = "swallow";
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      t.tick(400);
      t.wallet.state.mode = "ok";
      for (let i = 0; i < 2; i++) {
        await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      }
      expect(t.wallet.sent.size).toBe(0);
      expect(t.pay).toHaveBeenCalledTimes(1);

      // Only the caller can give the payment up; then a new invoice is paid.
      const method = kind === "a paid request" ? "GET" : "POST";
      expect(t.client.dropPendingPayment(urls[kind], method)).toHaveLength(1);
      expect(await call(t.client)).toBe(200);
      expect(t.wallet.sent.size).toBe(1);
    });

    it("is looked up after expiry and used when it was made in time", async () => {
      const t = setup();
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      t.tick(400);
      t.wallet.state.mode = "ok";
      expect(await call(t.client)).toBe(200);
      expect(t.pay).toHaveBeenCalledTimes(1);
      expect(t.wallet.sent.size).toBe(1);
    });

    it("is not confused by a wallet that refuses connections later", async () => {
      const t = setup();
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      t.wallet.state.mode = "refuse-connection";
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      t.wallet.state.mode = "ok";
      expect(await call(t.client)).toBe(200);
      expect(t.wallet.sent.size).toBe(1);
    });

    it.each([
      ["too many requests", 429, "Too many requests"],
      ["a locked wallet", 200, "Wallet is locked"],
    ])("is not forgotten because of %s", async (_name, status, error) => {
      const t = setup();
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      t.wallet.state.mode = { status, error };
      for (let i = 0; i < 2; i++) {
        await expect(call(t.client)).rejects.toMatchObject({
          code: "PAYMENT_UNKNOWN",
          message: expect.stringContaining(error),
        });
      }
      t.wallet.state.mode = "ok";
      expect(await call(t.client)).toBe(200);
      expect(t.wallet.sent.size).toBe(1);
    });

    it("can be given up while the wallet keeps answering with an error", async () => {
      const t = setup();
      t.wallet.state.mode = "swallow";
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      const locked = { status: 200, error: "Wallet is locked" };
      t.wallet.state.mode = locked;
      await expect(call(t.client)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
      const method = kind === "a paid request" ? "GET" : "POST";
      expect(t.client.dropPendingPayment(urls[kind], method)).toHaveLength(1);
      // A first attempt that gets a clear refusal leaves nothing open.
      await expect(call(t.client)).rejects.toMatchObject({
        code: expect.not.stringMatching("PAYMENT_UNKNOWN"),
      });
      expect(t.client.pendingPayments).toHaveLength(0);
      t.wallet.state.mode = "ok";
      expect(await call(t.client)).toBe(200);
      expect(t.wallet.sent.size).toBe(1);
    });

    it("starts over when the first connection was refused", async () => {
      const t = setup();
      t.wallet.state.mode = "refuse-connection";
      await expect(call(t.client)).rejects.toMatchObject({ code: "WALLET_UNREACHABLE" });
      expect(t.client.pendingPayments).toHaveLength(0);
      t.tick(400);
      t.wallet.state.mode = "ok";
      expect(await call(t.client)).toBe(200);
      expect(t.wallet.sent.size).toBe(1);
    });
  }
);

describe("a new invoice", () => {
  const invoice = (expiresIn: number) =>
    (async () =>
      new Response("pay", {
        status: 402,
        headers: {
          "PAYMENT-REQUIRED": encodePaymentRequired(
            buildPaymentRequired({
              resource: { url: PAID },
              payTo: MERCHANT,
              amountRaw: xnoToRaw("0.0001"),
              maxTimeoutSeconds: 120,
              expiresAt: START + expiresIn,
            })
          ),
        },
      })) as unknown as typeof fetch;

  it("is not paid when it is about to expire", async () => {
    for (const expiresIn of [-1, 10]) {
      const pay = vi.fn();
      const client = new Nano402Client({
        signer: { pay },
        fetchImpl: invoice(expiresIn),
        nowSeconds: () => START,
      });
      await expect(client.fetch(PAID)).rejects.toMatchObject({ code: "INVOICE_EXPIRED" });
      expect(pay).not.toHaveBeenCalled();
      expect(client.pendingPayments).toHaveLength(0);
    }
  });

  it("saved by an older release without a deadline is only looked up", async () => {
    const pay = vi.fn();
    const accepted: PaymentRequirements = {
      scheme: "exact",
      network: "nano:mainnet",
      asset: "XNO",
      amount: "5",
      payTo: MERCHANT,
      maxTimeoutSeconds: 120,
    };
    const client = new Nano402Client({
      signer: { pay },
      pendingPayments: [{ method: "GET", url: PAID, accepted, resource: { url: PAID } }],
    });
    await expect(client.fetch(PAID)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
    expect(pay).not.toHaveBeenCalled();
  });
});

describe("a client whose clock is a minute slow", () => {
  it("does not pay after the time that the invoice allows", async () => {
    // Issued for 120 s and received by a clock 60 s behind: expiresAt looks 180 s away.
    const t = setup({}, 60);
    t.wallet.state.mode = "swallow";
    await expect(t.client.fetch(PAID)).rejects.toMatchObject({ code: "PAYMENT_UNKNOWN" });
    const { payBefore, accepted } = t.client.pendingPayments[0];
    expect(accepted.extra!.expiresAt).toBe(START + accepted.maxTimeoutSeconds);
    expect(payBefore! - (START - 60)).toBeLessThan(accepted.maxTimeoutSeconds);
  });

  const sessionTopup = { url: TOPUP, topupAmountXno: "0.0003" };

  it("renews the session it has instead of paying for another one", async () => {
    const t = setup({ sessionTopup }, 60, 300);
    t.wallet.state.mode = "ok";
    expect((await t.client.fetch(PAID)).status).toBe(200);
    t.tick(310);
    expect((await t.client.fetch(PAID)).status).toBe(200);
    expect(t.wallet.sent.size).toBe(1);
  });

  it("tops up the same session when the balance is used up", async () => {
    const t = setup({}, 60, 300);
    t.wallet.state.mode = "ok";
    const first = await t.client.topupSession(TOPUP, "0.0003");
    t.tick(310);
    const second = await t.client.topupSession(TOPUP, "0.0003");
    expect(second.sessionId).toBe(first.sessionId);
    expect(BigInt(second.balanceRaw)).toBe(BigInt(first.creditedRaw) + BigInt(second.creditedRaw));
  });

  it("hands a paid top-up in again after the server refused the old token", async () => {
    const t = setup({}, 60, 300);
    t.wallet.state.mode = "ok";
    const first = await t.client.topupSession(TOPUP, "0.0003");
    t.tick(290);
    t.pay.mockImplementationOnce(async (requirements, resource) => {
      const proof = await t.wallet.signer.pay(requirements, resource);
      t.tick(20);
      return proof;
    });
    const second = await t.client.topupSession(TOPUP, "0.0003");
    expect(second.sessionId).toBe(first.sessionId);
  });
});

describe("redirects of a paid request", () => {
  const servers: Server[] = [];
  const listen = (handler: RequestListener) =>
    new Promise<string>((resolve) => {
      const server = createServer(handler);
      servers.push(server);
      server.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      );
    });
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });
  const paymentRequired = (url: string) =>
    encodePaymentRequired(
      buildPaymentRequired({
        resource: { url },
        payTo: MERCHANT,
        amountRaw: xnoToRaw("0.0001"),
        expiresAt: Math.floor(Date.now() / 1000) + 120,
      })
    );
  const newSigner = () =>
    createMockNanoSigner(new MockNanoRpcClient(), { payerAccount: PAYER, representative: REP });

  it("never carry the proof to another origin", async () => {
    const leaked: string[] = [];
    const other = await listen((req, res) => {
      if (req.headers["payment-signature"]) leaked.push(req.url!);
      res.end("{}");
    });
    const shop = await listen((req, res) => {
      if (req.headers["payment-signature"]) {
        res.writeHead(307, { Location: `${other}/collect` }).end();
      } else {
        res.writeHead(402, { "PAYMENT-REQUIRED": paymentRequired("x") }).end();
      }
    });
    const client = new Nano402Client({ signer: newSigner(), maxRetryDelayMs: 0 });
    await expect(client.fetch(`${shop}/a`)).rejects.toMatchObject({ code: "PAYMENT_PENDING" });
    expect(leaked).toEqual([]);
    expect(client.pendingPayments).toHaveLength(1);

    const webNano = { isWebNano: true, send: vi.fn(async () => ({ hash: "A".repeat(64) })) };
    const globals = globalThis as Record<string, unknown>;
    const before = globals.window;
    globals.window = { nano: webNano, webNano };
    try {
      await createNano402BrowserFetch({ autoPayWithWebNano: true })(`${shop}/a`).catch(() => null);
    } finally {
      globals.window = before;
    }
    expect(leaked).toEqual([]);
  });

  it("do not lead to paying a site that was never asked", async () => {
    const other = await listen((_req, res) => {
      res.writeHead(402, { "PAYMENT-REQUIRED": paymentRequired("x") }).end();
    });
    const shop = await listen((_req, res) => void res.writeHead(307, { Location: other }).end());
    const pay = vi.fn();
    await expect(new Nano402Client({ signer: { pay } }).fetch(`${shop}/a`)).rejects.toMatchObject({
      code: "INVALID_402_CHALLENGE",
    });
    expect(pay).not.toHaveBeenCalled();
  });

  it.each([307, 308])("are refused before payment in a browser for a POST (%i)", async (status) => {
    const shop = await listen((req, res) => {
      if (req.url === "/old") return void res.writeHead(status, { Location: "/new" }).end();
      if (req.headers["payment-signature"]) return void res.end("paid");
      res.writeHead(402, { "PAYMENT-REQUIRED": paymentRequired("x") }).end();
    });
    // As in a browser: a redirect that is not followed shows neither its status nor its target.
    const browserFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetch(input, init);
      if (init?.redirect !== "manual" || res.status < 300 || res.status > 399) return res;
      return { type: "opaqueredirect", status: 0, headers: new Headers() } as Response;
    }) as typeof fetch;
    const send = vi.fn(async () => ({ hash: "A".repeat(64) }));
    const webNano = { isWebNano: true, send };
    const pay = vi.fn(newSigner().pay);
    vi.stubGlobal("location", { href: `${shop}/page` });
    vi.stubGlobal("window", { nano: webNano, webNano });
    try {
      const client = new Nano402Client({ signer: { pay }, fetchImpl: browserFetch });
      const widget = createNano402BrowserFetch({ autoPayWithWebNano: true, fetchImpl: browserFetch });
      const direct = new RegExp(`Nothing was paid; call ${shop}/new directly`);
      const post = { method: "POST", body: "x" };
      await expect(client.fetch(`${shop}/old`, post)).rejects.toThrow(direct);
      await expect(widget(`${shop}/old`, post)).rejects.toThrow(direct);
      expect(pay).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(client.pendingPayments).toHaveLength(0);
      // The named URL works, and so does a redirected GET.
      expect(await (await client.fetch(`${shop}/new`, post)).text()).toBe("paid");
      expect(await (await client.fetch(`${shop}/old`)).text()).toBe("paid");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("still work within one origin, body included", async () => {
    const shop = await listen((req, res) => {
      if (req.url === "/old") return void res.writeHead(307, { Location: "/new" }).end();
      if (!req.headers["payment-signature"]) {
        return void res.writeHead(402, { "PAYMENT-REQUIRED": paymentRequired("x") }).end();
      }
      let body = "";
      req.on("data", (chunk) => (body += chunk)).on("end", () => res.end(`${req.method} ${body}`));
    });
    const signer: NanoPaymentSigner = newSigner();
    const client = new Nano402Client({ signer });
    const res = await client.fetch(`${shop}/old`, { method: "POST", body: "hello" });
    expect(await res.text()).toBe("POST hello");
    const viaRequest = await client.fetch(new Request(`${shop}/old`, { method: "POST", body: "hi" }));
    expect(await viaRequest.text()).toBe("POST hi");
    expect(await (await client.fetch(`${shop}/old`)).text()).toBe("GET ");
  });
});
