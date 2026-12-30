import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import {
  Nano402Error,
  createMockNanoSigner,
  createNano402Fetch,
  createRpcWalletSigner,
} from "../src/client";
import { InMemoryLedgerClient } from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { signSessionToken } from "../src/session";
import { createNano402SessionRoutes } from "../src/sessions-routes";
import type { SettleResponse } from "../src/x402";
import { MERCHANT, PAYER, REP } from "./fixtures";

const SECRET = "client-sdk-secret";

function createTestServer() {
  let now = 1700000000;
  const rpc = new MockNanoRpcClient();
  const ledger = new InMemoryLedgerClient();
  const app = new Hono();

  app.get("/free", (c) => c.json({ free: true }));

  app.route(
    "/api/sessions",
    createNano402SessionRoutes({
      payTo: MERCHANT,
      sessionSecret: SECRET,
      minTopupXno: "0.0001",
      rpcClient: rpc,
      ledger,
      nowSeconds: () => now,
      confirmTimeoutMs: 50,
      confirmPollIntervalMs: 50,
    })
  );

  app.on(
    ["GET", "POST"],
    "/api/paid",
    nano402({
      priceXno: "0.0001",
      payTo: MERCHANT,
      sessionSecret: SECRET,
      rpcClient: rpc,
      ledger,
      nowSeconds: () => now,
      confirmTimeoutMs: 50,
      confirmPollIntervalMs: 50,
    }),
    async (c) => {
      const body = c.req.method === "POST" ? await c.req.text() : undefined;
      return c.json({ unlocked: true, echo: body, header: c.req.header("X-Custom") });
    }
  );

  const serverFetch: typeof fetch = (input, init) =>
    Promise.resolve(
      app.request(input instanceof Request ? input : String(input), init)
    );

  return {
    app,
    rpc,
    ledger,
    serverFetch,
    getNow: () => now,
    setNow: (t: number) => {
      now = t;
    },
  };
}

describe("Nano402 Client / AI-Agent SDK", () => {
  it("pays 402 challenges per request, preserves Request headers/POST body, and fires receipt callback", async () => {
    const { rpc, serverFetch, getNow } = createTestServer();
    const receipts: SettleResponse[] = [];
    const signer = createMockNanoSigner(rpc, {
      payerAccount: PAYER,
      representative: REP,
      nowSeconds: getNow,
    });

    const { fetch: paidFetch } = createNano402Fetch({
      signer,
      fetchImpl: serverFetch,
      maxAmountXno: "0.001",
      nowSeconds: getNow,
      onPaymentSettled: (receipt) => receipts.push(receipt),
    });

    expect((await paidFetch("http://localhost/free")).status).toBe(200);

    const req = new Request("http://localhost/api/paid", {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Custom": "hello" },
      body: "payload-data",
    });

    const paidRes = await paidFetch(req);
    expect(paidRes.status).toBe(200);
    expect(await paidRes.json()).toEqual({
      unlocked: true,
      echo: "payload-data",
      header: "hello",
    });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].success).toBe(true);
  });

  it("enforces spend-limit cap BEFORE signer.pay and rejects ReadableStream / missing signer / bad network", async () => {
    const { serverFetch } = createTestServer();
    const paySpy = vi.fn();

    const { fetch: cappedFetch } = createNano402Fetch({
      signer: { pay: paySpy },
      fetchImpl: serverFetch,
      maxAmountXno: "0.00005",
    });
    await expect(cappedFetch("http://localhost/api/paid")).rejects.toMatchObject({
      code: "SPEND_LIMIT_EXCEEDED",
    });
    expect(paySpy).not.toHaveBeenCalled();

    const { fetch: noSignerFetch } = createNano402Fetch({
      fetchImpl: serverFetch,
    });
    await expect(noSignerFetch("http://localhost/api/paid")).rejects.toMatchObject({
      code: "SIGNER_REQUIRED",
    });

    const { fetch: wrongNetFetch } = createNano402Fetch({
      signer: { pay: paySpy },
      fetchImpl: serverFetch,
      allowedNetworks: ["nano:test"],
    });
    await expect(wrongNetFetch("http://localhost/api/paid")).rejects.toMatchObject({
      code: "NO_COMPATIBLE_REQUIREMENT",
    });

    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
    });
    await expect(
      cappedFetch("http://localhost/api/paid", { method: "POST", body: stream })
    ).rejects.toMatchObject({ code: "NON_REPLAYABLE_BODY" });
  });

  it("auto-tops up via 2-step intent, shares a single-flight lock on concurrent 402s, and never burns funds on expired token", async () => {
    const { rpc, serverFetch, getNow, setNow } = createTestServer();
    const baseSigner = createMockNanoSigner(rpc, {
      payerAccount: PAYER,
      representative: REP,
      nowSeconds: getNow,
    });
    const paySpy = vi.fn(baseSigner.pay.bind(baseSigner));

    const { client, fetch: paidFetch } = createNano402Fetch({
      signer: { pay: paySpy },
      fetchImpl: serverFetch,
      maxAmountXno: "0.001",
      nowSeconds: getNow,
      sessionTopup: {
        url: "http://localhost/api/sessions/topup",
        topupAmountXno: "0.0003",
      },
    });

    // Seed an EXPIRED token — client must clear it before signing, burning ZERO funds!
    const expiredToken = await signSessionToken("old_sess", SECRET, {
      nowSeconds: getNow() - 100,
      ttlSeconds: 10,
    });
    client.setSessionToken(expiredToken);

    // Fire 3 concurrent requests on cold start — single-flight lock ensures ONLY 1 on-chain top-up!
    const results = await Promise.all([
      paidFetch("http://localhost/api/paid"),
      paidFetch("http://localhost/api/paid"),
      paidFetch("http://localhost/api/paid"),
    ]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(paySpy).toHaveBeenCalledTimes(1);
    expect(client.sessionToken).not.toBe(expiredToken);

    // Even if a server-side token becomes invalid BEFORE local exp, 401 on /intent clears it BEFORE signer.pay!
    const forgedToken = await signSessionToken("other", "different-secret", {
      nowSeconds: getNow(),
      ttlSeconds: 600,
    });
    client.setSessionToken(forgedToken);
    setNow(getNow() + 1);

    const recovered = await paidFetch("http://localhost/api/paid");
    expect(recovered.status).toBe(200);
    // Only 1 additional payment (the recovered anonymous top-up), zero wasted sends!
    expect(paySpy).toHaveBeenCalledTimes(2);
  });

  it("does NOT leak Bearer token or top-up intent to untrusted cross-origin URLs", async () => {
    const capturedHeaders: Headers[] = [];
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      capturedHeaders.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
      return new Response("ok", { status: 200 });
    });

    const validToken = await signSessionToken("merchant_s1", SECRET, {
      ttlSeconds: 3600,
    });
    const { fetch: paidFetch } = createNano402Fetch({
      fetchImpl: mockFetch,
      sessionToken: validToken,
      sessionTopup: {
        url: "https://merchant.example/api/sessions/topup",
        topupAmountXno: "0.0002",
      },
    });

    // Allowed origin receives Bearer token
    await paidFetch("https://merchant.example/api/paid");
    expect(capturedHeaders[0].get("Authorization")).toBe(`Bearer ${validToken}`);

    // Untrusted origin does NOT receive Bearer token
    await paidFetch("https://evil.example/steal");
    expect(capturedHeaders[1].get("Authorization")).toBeNull();

    // Explicit Authorization header on Request is NOT overwritten when init.headers is also passed
    const reqWithAuth = new Request("https://merchant.example/api/paid", {
      headers: { Authorization: "Bearer caller.override" },
    });
    await paidFetch(reqWithAuth, { headers: { "X-Extra": "1" } });
    expect(capturedHeaders[2].get("Authorization")).toBe("Bearer caller.override");
  });

  it("keys topupSession single-flight lock by URL and amount", async () => {
    const { rpc, serverFetch, getNow } = createTestServer();
    const baseSigner = createMockNanoSigner(rpc, {
      payerAccount: PAYER,
      representative: REP,
      nowSeconds: getNow,
    });
    const paySpy = vi.fn(baseSigner.pay.bind(baseSigner));

    const { client } = createNano402Fetch({
      signer: { pay: paySpy },
      fetchImpl: serverFetch,
      nowSeconds: getNow,
    });

    const [t1, t2] = await Promise.all([
      client.topupSession("http://localhost/api/sessions/topup", "0.0001"),
      client.topupSession("http://localhost/api/sessions/topup", "0.0002"),
    ]);
    expect(paySpy).toHaveBeenCalledTimes(2);
    expect(t1.creditedRaw).not.toBe(t2.creditedRaw);
  });

  it("createRpcWalletSigner validates block hash and handles non-JSON errors safely", async () => {
    const blockHash = "f".repeat(64);
    const okFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ block: blockHash }), { status: 200 })
    );

    const signer = createRpcWalletSigner({
      rpcUrl: "http://127.0.0.1:7076",
      wallet: "WALLET_ID",
      sourceAccount: PAYER,
      fetchImpl: okFetch,
    });

    const proof = await signer.pay(
      {
        scheme: "exact",
        network: "nano:mainnet",
        asset: "XNO",
        amount: "100000",
        payTo: MERCHANT,
        maxTimeoutSeconds: 120,
        extra: { challengeId: "chal-99" },
      },
      { url: "http://localhost/api/paid" }
    );
    expect(proof).toEqual({
      hash: blockHash.toUpperCase(),
      challengeId: "chal-99",
    });

    const badJsonSigner = createRpcWalletSigner({
      rpcUrl: "http://127.0.0.1:7076",
      wallet: "WALLET_ID",
      sourceAccount: PAYER,
      fetchImpl: async () => new Response("<html>502</html>", { status: 502 }),
    });
    await expect(
      badJsonSigner.pay(
        {
          scheme: "exact",
          network: "nano:mainnet",
          asset: "XNO",
          amount: "100000",
          payTo: MERCHANT,
          maxTimeoutSeconds: 120,
        },
        { url: "http://localhost/api/paid" }
      )
    ).rejects.toBeInstanceOf(Nano402Error);
  });
});
