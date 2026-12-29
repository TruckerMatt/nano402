import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { InMemoryLedgerClient } from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { signSessionToken } from "../src/session";
import {
  decodePaymentRequired,
  decodePaymentResponse,
  encodeBase64Json,
  xnoToRaw,
  type PaymentPayload,
} from "../src/x402";
import { MERCHANT, OTHER, PAYER, makeValidBlock } from "./fixtures";

const SECRET = "test-session-secret";
const PRICE_XNO = "0.0001";
const PRICE_RAW = xnoToRaw(PRICE_XNO);

function setupApp(options?: {
  payTo?: string;
  now?: number;
  sessionSecret?: string;
  uniqueInvoiceAmount?: boolean;
  requireChallenge?: boolean;
}) {
  let currentNow = options?.now ?? 1700000000;
  const rpc = new MockNanoRpcClient();
  const ledger = new InMemoryLedgerClient();
  const app = new Hono();

  app.get("/free", (c) => c.json({ ok: true }));
  app.on(
    ["GET", "POST"],
    "/paid",
    nano402({
      priceXno: PRICE_XNO,
      payTo: options?.payTo ?? MERCHANT,
      sessionSecret: options?.sessionSecret ?? SECRET,
      uniqueInvoiceAmount: options?.uniqueInvoiceAmount ?? true,
      requireChallenge: options?.requireChallenge ?? true,
      rpcClient: rpc,
      ledger,
      nowSeconds: () => currentNow,
      confirmTimeoutMs: 100,
      confirmPollIntervalMs: 50,
      maxTimeoutSeconds: 120,
    }),
    (c) => c.json({ secretData: 42 })
  );

  return {
    app,
    rpc,
    ledger,
    setNow: (t: number) => {
      currentNow = t;
    },
  };
}

async function getChallenge(app: Hono, method = "GET") {
  const res = await app.request("/paid", { method });
  expect(res.status).toBe(402);
  const header = res.headers.get("PAYMENT-REQUIRED");
  expect(header).toBeTruthy();
  const decoded = decodePaymentRequired(header!);
  expect(decoded.ok).toBe(true);
  if (!decoded.ok) throw new Error(decoded.error);
  return decoded.value;
}

describe("nano402 Hono middleware", () => {
  it("rejects zero priceXno eagerly", () => {
    expect(() => nano402({ priceXno: "0" })).toThrow();
  });

  it("allows free routes and returns 500 for invalid merchant address", async () => {
    const { app } = setupApp();
    expect((await app.request("/free")).status).toBe(200);

    const { app: badApp } = setupApp({ payTo: "nano_YOUR_ADDRESS_HERE" });
    expect((await badApp.request("/paid")).status).toBe(500);
  });

  it("issues stateless HMAC challenge with ZERO DO writes, unique exact amount, and settles cleanly", async () => {
    const now = 1700000000;
    const { app, rpc, ledger } = setupApp({ now });
    const issueSpy = vi.spyOn(ledger, "issueChallenge");

    const challenge = await getChallenge(app);
    // Zero storage writes on unauthenticated 402!
    expect(issueSpy).not.toHaveBeenCalled();
    expect(challenge.accepts[0].extra?.exactAmount).toBe(true);
    expect(BigInt(challenge.accepts[0].amount) > PRICE_RAW).toBe(true);

    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, {
      block,
      amount: challenge.accepts[0].amount,
      local_timestamp: now.toString(),
    });

    const payload: PaymentPayload = {
      x402Version: 2,
      accepted: challenge.accepts[0],
      payload: {
        block,
        challengeId: challenge.accepts[0].extra?.challengeId,
      },
    };

    const res = await app.request("/paid", {
      headers: { "PAYMENT-SIGNATURE": encodeBase64Json(payload) },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ secretData: 42 });

    const decodedResp = decodePaymentResponse(res.headers.get("PAYMENT-RESPONSE")!);
    expect(decodedResp).toEqual({
      ok: true,
      value: {
        success: true,
        transaction: hash,
        network: "nano:mainnet",
        payer: PAYER,
      },
    });
  });

  it("rejects cross-method challenge reuse, mismatched challengeIds, and invalid requirements", async () => {
    const now = 1700000000;
    const { app, rpc } = setupApp({ now });
    const getChal = await getChallenge(app, "GET");
    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, {
      block,
      amount: getChal.accepts[0].amount,
      local_timestamp: now.toString(),
    });

    // Using GET challenge on POST route fails 402
    const crossMethod = await app.request("/paid", {
      method: "POST",
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: getChal.accepts[0],
          payload: { block },
        }),
      },
    });
    expect(crossMethod.status).toBe(402);

    // Mismatched challengeId between payload and accepted.extra fails 402
    const mismatchedId = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: getChal.accepts[0],
          payload: { block, challengeId: "different-id" },
        }),
      },
    });
    expect(mismatchedId.status).toBe(402);
    expect(((await mismatchedId.json()) as { code?: string }).code).toBe(
      "CHALLENGE_MISMATCH"
    );

    // Wrong network / payTo
    const wrongNet = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: { ...getChal.accepts[0], network: "nano:test" },
          payload: { block },
        }),
      },
    });
    expect(wrongNet.status).toBe(402);

    const wrongPayTo = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: { ...getChal.accepts[0], payTo: OTHER },
          payload: { block },
        }),
      },
    });
    expect(wrongPayTo.status).toBe(402);
  });

  it("blocks replay BEFORE calling Nano RPC and maps RPC_ERROR to 503 Retry-After", async () => {
    const now = 1700000000;
    const { app, rpc } = setupApp({ now });

    const chal1 = await getChallenge(app);
    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, {
      block,
      amount: chal1.accepts[0].amount,
      local_timestamp: now.toString(),
    });

    const first = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: chal1.accepts[0],
          payload: { block },
        }),
      },
    });
    expect(first.status).toBe(200);

    // Pre-RPC replay rejection
    const processSpy = vi.spyOn(rpc, "process");
    const chal2 = await getChallenge(app);
    const replay = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: chal2.accepts[0],
          payload: { block },
        }),
      },
    });
    expect(replay.status).toBe(409);
    expect(processSpy).not.toHaveBeenCalled();

    // RPC_ERROR returns 503 with Retry-After
    const { block: b2, hash: h2 } = makeValidBlock({
      link: "F".repeat(64),
      signature: "F".repeat(128),
    });
    rpc.registerValidBlock(h2, {
      block: b2,
      amount: chal2.accepts[0].amount,
      infoError: "upstream timeout",
    });
    const outage = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: chal2.accepts[0],
          payload: { hash: h2 },
        }),
      },
    });
    expect(outage.status).toBe(503);
    expect(outage.headers.get("Retry-After")).toBe("5");
  });

  it("supports HMAC Bearer session metering with X-Nano402-Balance-Raw and rejects forged tokens", async () => {
    const now = 1700000000;
    const { app, ledger } = setupApp({ now });
    await ledger.credit("sess_1", (PRICE_RAW * 2n).toString());

    expect(
      (
        await app.request("/paid", {
          headers: { Authorization: "Bearer sess_1.forged" },
        })
      ).status
    ).toBe(402);

    const token = await signSessionToken("sess_1", SECRET, {
      nowSeconds: now,
      ttlSeconds: 300,
    });

    const r1 = await app.request("/paid", {
      headers: { Authorization: `bearer ${token}` },
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("X-Nano402-Balance-Raw")).toBe(PRICE_RAW.toString());

    const r2 = await app.request("/paid", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("X-Nano402-Balance-Raw")).toBe("0");

    expect(
      (
        await app.request("/paid", {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status
    ).toBe(402);
  });

  it("supports requireChallenge: false mode and rejects malformed headers / expired challenges", async () => {
    const now = 1700000000;
    const { app, rpc, setNow } = setupApp({ now });

    expect(
      (
        await app.request("/paid", {
          headers: { "PAYMENT-SIGNATURE": "!!!bad!!!" },
        })
      ).status
    ).toBe(402);

    const chal = await getChallenge(app);
    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, {
      block,
      amount: chal.accepts[0].amount,
      local_timestamp: now.toString(),
    });
    setNow(now + 121);
    const expired = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: chal.accepts[0],
          payload: { block },
        }),
      },
    });
    expect(expired.status).toBe(402);
    expect(((await expired.json()) as { code?: string }).code).toBe(
      "CHALLENGE_EXPIRED"
    );

    const { app: noChalApp, rpc: rpc2 } = setupApp({
      now,
      requireChallenge: false,
      uniqueInvoiceAmount: false,
    });
    const { block: b2, hash: h2 } = makeValidBlock({
      link: "9".repeat(64),
      signature: "9".repeat(128),
    });
    rpc2.registerValidBlock(h2, {
      block: b2,
      amount: PRICE_RAW.toString(),
      local_timestamp: now.toString(),
    });
    const noChalRes = await noChalApp.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: {
            scheme: "exact",
            network: "nano:mainnet",
            asset: "XNO",
            amount: PRICE_RAW.toString(),
            payTo: MERCHANT,
            maxTimeoutSeconds: 120,
          },
          payload: { hash: h2 },
        }),
      },
    });
    expect(noChalRes.status).toBe(200);
  });

  it("allows overpayment on stateful challenge when uniqueInvoiceAmount is false", async () => {
    const now = 1700000000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    const app = new Hono();
    app.get(
      "/paid",
      nano402({
        priceXno: PRICE_XNO,
        payTo: MERCHANT,
        uniqueInvoiceAmount: false,
        rpcClient: rpc,
        ledger,
        nowSeconds: () => now,
      }),
      (c) => c.json({ ok: true })
    );

    const chal = await getChallenge(app);
    const { block, hash } = makeValidBlock({ link: "7".repeat(64) });
    rpc.registerValidBlock(hash, {
      block,
      amount: (PRICE_RAW + 500n).toString(),
      local_timestamp: now.toString(),
    });

    const res = await app.request("/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: chal.accepts[0],
          payload: { block },
        }),
      },
    });
    expect(res.status).toBe(200);
  });
});
