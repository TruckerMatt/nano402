import { describe, it, expect } from "vitest";
import {
  expressNano402,
  type ExpressLikeRequest,
  type ExpressLikeResponse,
} from "../src/adapters/express";
import { InMemoryLedgerClient } from "../src/ledger-do";
import { MockNanoRpcClient } from "../src/rpc";
import { signSessionToken } from "../src/session";
import {
  decodePaymentRequired,
  decodePaymentResponse,
  encodeBase64Json,
  xnoToRaw,
  type PaymentPayload,
} from "../src/x402";
import { MERCHANT, makeValidBlock } from "./fixtures";

const SECRET = "express-session-secret";
const PRICE_XNO = "0.0001";
const PRICE_RAW = xnoToRaw(PRICE_XNO);

function invokeMiddleware(
  mw: ReturnType<typeof expressNano402>,
  headers: Record<string, string> = {},
  extraReq: Partial<ExpressLikeRequest> = {}
) {
  return new Promise<{
    nextCalled: boolean;
    status: number;
    headers: Record<string, string>;
    body: unknown;
  }>((resolve, reject) => {
    const resHeaders: Record<string, string> = {};
    let statusCode = 200;

    const req: ExpressLikeRequest = {
      method: "GET",
      headers,
      baseUrl: "/v1",
      originalUrl: "/v1/paid",
      path: "/paid",
      protocol: "http",
      get: (name) => (name.toLowerCase() === "host" ? "localhost:3000" : undefined),
      ...extraReq,
    };

    const res: ExpressLikeResponse = {
      setHeader(name, value) {
        resHeaders[name] = value;
      },
      status(code) {
        statusCode = code;
        return res;
      },
      json(body) {
        resolve({ nextCalled: false, status: statusCode, headers: resHeaders, body });
      },
    };

    void mw(req, res, (err) => {
      if (err) {
        reject(err);
      } else {
        resolve({ nextCalled: true, status: statusCode, headers: resHeaders, body: null });
      }
    });
  });
}

describe("expressNano402 adapter", () => {
  it("handles stateless challenge with baseUrl/wsUrl, exact amount, mixed-case headers, replay, and 503", async () => {
    const now = 1700000000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    const mw = expressNano402({
      payTo: MERCHANT,
      priceXno: PRICE_XNO,
      rpcClient: rpc,
      ledger,
      sessionSecret: SECRET,
      wsUrl: "wss://rpc.nano.to/ws",
      nowSeconds: () => now,
      confirmTimeoutMs: 50,
      confirmPollIntervalMs: 50,
    });

    const challengeRes = await invokeMiddleware(mw);
    expect(challengeRes.status).toBe(402);
    const decodedChallenge = decodePaymentRequired(
      challengeRes.headers["PAYMENT-REQUIRED"]
    );
    expect(decodedChallenge.ok).toBe(true);
    if (!decodedChallenge.ok) throw new Error(decodedChallenge.error);
    expect(decodedChallenge.value.accepts[0].extra?.wsUrl).toBe(
      "wss://rpc.nano.to/ws"
    );

    // Wrong baseUrl rejected (prevents cross-router challenge collision)
    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, {
      block,
      amount: decodedChallenge.value.accepts[0].amount,
      local_timestamp: now.toString(),
    });
    const wrongRouter = await invokeMiddleware(
      mw,
      {
        "Payment-Signature": encodeBase64Json({
          x402Version: 2,
          accepted: decodedChallenge.value.accepts[0],
          payload: { block },
        }),
      },
      { baseUrl: "/v2" }
    );
    expect(wrongRouter.nextCalled).toBe(false);
    expect(wrongRouter.status).toBe(402);

    // Forged header rejected
    const forged = await invokeMiddleware(mw, { "payment-signature": "anything" });
    expect(forged.status).toBe(402);

    // Valid payment settles with PAYMENT-RESPONSE
    const payload: PaymentPayload = {
      x402Version: 2,
      accepted: decodedChallenge.value.accepts[0],
      payload: { block },
    };
    const okRes = await invokeMiddleware(mw, {
      "PAYMENT-SIGNATURE": encodeBase64Json(payload),
    });
    expect(okRes.nextCalled).toBe(true);
    const settle = decodePaymentResponse(okRes.headers["PAYMENT-RESPONSE"]);
    expect(settle.ok && settle.value.transaction).toBe(hash);

    // Replay rejected 409
    const chal2 = decodePaymentRequired(
      (await invokeMiddleware(mw)).headers["PAYMENT-REQUIRED"]
    );
    if (!chal2.ok) throw new Error(chal2.error);
    const replay = await invokeMiddleware(mw, {
      "payment-signature": encodeBase64Json({
        x402Version: 2,
        accepted: chal2.value.accepts[0],
        payload: { block },
      }),
    });
    expect(replay.status).toBe(409);

    // RPC_ERROR mapped to 503
    const { block: b2, hash: h2 } = makeValidBlock({
      link: "8".repeat(64),
      signature: "8".repeat(128),
    });
    rpc.registerValidBlock(h2, {
      block: b2,
      amount: chal2.value.accepts[0].amount,
      infoError: "offline",
    });
    const outage = await invokeMiddleware(mw, {
      "payment-signature": encodeBase64Json({
        x402Version: 2,
        accepted: chal2.value.accepts[0],
        payload: { hash: h2 },
      }),
    });
    expect(outage.status).toBe(503);
    expect(outage.headers["Retry-After"]).toBe("5");
  });

  it("supports HMAC Bearer session metering and returns 500 for invalid payTo", async () => {
    const now = 1700000000;
    const ledger = new InMemoryLedgerClient();
    await ledger.credit("exp_s1", PRICE_RAW.toString());
    const mw = expressNano402({
      payTo: MERCHANT,
      priceXno: PRICE_XNO,
      ledger,
      sessionSecret: SECRET,
      nowSeconds: () => now,
    });

    const token = await signSessionToken("exp_s1", SECRET, {
      nowSeconds: now,
      ttlSeconds: 300,
    });
    const ok = await invokeMiddleware(mw, { Authorization: `bearer ${token}` });
    expect(ok.nextCalled).toBe(true);
    expect(ok.headers["X-Nano402-Balance-Raw"]).toBe("0");

    const depleted = await invokeMiddleware(mw, {
      Authorization: `Bearer ${token}`,
    });
    expect(depleted.nextCalled).toBe(false);
    expect(depleted.status).toBe(402);

    const badMw = expressNano402({
      payTo: "nano_invalid",
      priceXno: PRICE_XNO,
    });
    expect((await invokeMiddleware(badMw)).status).toBe(500);
  });
});
