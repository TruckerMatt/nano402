import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { InMemoryLedgerClient } from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { createNano402SessionRoutes } from "../src/sessions-routes";
import { signSessionToken } from "../src/session";
import {
  decodePaymentRequired,
  encodeBase64Json,
  xnoToRaw,
} from "../src/x402";
import { MERCHANT, makeValidBlock } from "./fixtures";

const SECRET = "test-session-secret-long-enough";
const PRICE_RAW = xnoToRaw("0.0001");

describe("Nano402 prepaid sessions routes (2-step intent & anti-front-running)", () => {
  it("rejects zero minTopupXno at config time", () => {
    expect(() => createNano402SessionRoutes({ minTopupXno: "0" })).toThrow();
  });

  it("enforces 2-step intent, exact unique raw amount, replay protection, cross-endpoint replay, and metering", async () => {
    const now = 1700000000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    const app = new Hono();

    app.route(
      "/api/sessions",
      createNano402SessionRoutes({
        payTo: MERCHANT,
        sessionSecret: SECRET,
        minTopupXno: "0.0001",
        sessionTtlSeconds: 3600,
        wsUrl: "wss://rpc.nano.to/ws",
        rpcClient: rpc,
        ledger,
        nowSeconds: () => now,
      })
    );

    app.get(
      "/api/paid",
      nano402({
        priceXno: "0.0001",
        payTo: MERCHANT,
        sessionSecret: SECRET,
        rpcClient: rpc,
        ledger,
        nowSeconds: () => now,
      }),
      (c) => c.json({ ok: true })
    );

    // 1. Metadata
    const infoRes = await app.request("/api/sessions/topup");
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({
      payTo: MERCHANT,
      network: "nano:mainnet",
      asset: "XNO",
      minTopupXno: "0.0001",
      requireTopupIntent: true,
      intentUrl: "topup/intent",
    });

    // 2. Bare POST /topup without intentToken rejected 400
    const noIntent = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hash: "A".repeat(64) }),
    });
    expect(noIntent.status).toBe(400);
    expect(((await noIntent.json()) as { code?: string }).code).toBe(
      "INTENT_REQUIRED"
    );

    // 3. Create intent for 0.0002 XNO -> exact unique amount > 0.0002 XNO
    const intentRes = await app.request("/api/sessions/topup/intent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountXno: "0.0002" }),
    });
    expect(intentRes.status).toBe(200);
    const intent1 = (await intentRes.json()) as {
      intentToken: string;
      amountRaw: string;
      exactAmount: boolean;
    };
    expect(intent1.exactAmount).toBe(true);
    expect(BigInt(intent1.amountRaw) > PRICE_RAW * 2n).toBe(true);

    // Wrong amount (missing unique raw offset) is rejected with AMOUNT_MISMATCH!
    const { block: wrongAmtBlock, hash: wrongAmtHash } = makeValidBlock({
      link: "1".repeat(64),
      signature: "1".repeat(128),
    });
    rpc.registerValidBlock(wrongAmtHash, {
      block: wrongAmtBlock,
      amount: (PRICE_RAW * 2n).toString(),
      local_timestamp: now.toString(),
    });
    const wrongAmtTopup = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        intentToken: intent1.intentToken,
        block: wrongAmtBlock,
      }),
    });
    expect(wrongAmtTopup.status).toBe(402);
    expect(((await wrongAmtTopup.json()) as { code?: string }).code).toBe(
      "AMOUNT_MISMATCH"
    );

    // Correct exact unique amount succeeds
    const { block: block1, hash: hash1 } = makeValidBlock({
      link: "2".repeat(64),
      signature: "2".repeat(128),
    });
    rpc.registerValidBlock(hash1, {
      block: block1,
      amount: intent1.amountRaw,
      local_timestamp: now.toString(),
    });

    const topup1 = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        intentToken: intent1.intentToken,
        block: block1,
      }),
    });
    expect(topup1.status).toBe(200);
    const data1 = (await topup1.json()) as {
      sessionId: string;
      token: string;
      transaction: string;
    };
    expect(data1.transaction).toBe(hash1);

    // Cross-endpoint replay: block1 redeemed on /topup MUST be rejected (409) on /api/paid before RPC
    const infoSpy = vi.spyOn(rpc, "blockInfo");
    const paidChalRes = await app.request("/api/paid");
    const paidChal = decodePaymentRequired(paidChalRes.headers.get("PAYMENT-REQUIRED")!);
    if (!paidChal.ok) throw new Error(paidChal.error);

    const crossReplay = await app.request("/api/paid", {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted: paidChal.value.accepts[0],
          payload: { hash: hash1 },
        }),
      },
    });
    expect(crossReplay.status).toBe(409);
    expect(infoSpy).not.toHaveBeenCalled();

    // Session-bound intent: top up SAME sessionId using existing Bearer token
    const intent2Res = await app.request("/api/sessions/topup/intent", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data1.token}`,
      },
      body: JSON.stringify({ amountXno: "0.0001" }),
    });
    const intent2 = (await intent2Res.json()) as {
      intentToken: string;
      amountRaw: string;
      sessionId: string;
    };
    expect(intent2.sessionId).toBe(data1.sessionId);

    // Trying to redeem session-bound intent WITHOUT Bearer token -> 401
    const unboundRedeem = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        intentToken: intent2.intentToken,
        hash: "9".repeat(64),
      }),
    });
    expect(unboundRedeem.status).toBe(401);

    // Matching Bearer token tops up same session
    const { block: block2, hash: hash2 } = makeValidBlock({
      link: "3".repeat(64),
      signature: "3".repeat(128),
    });
    rpc.registerValidBlock(hash2, {
      block: block2,
      amount: intent2.amountRaw,
      local_timestamp: now.toString(),
    });
    const topup2 = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data1.token}`,
      },
      body: JSON.stringify({
        intentToken: intent2.intentToken,
        block: block2,
      }),
    });
    expect(topup2.status).toBe(200);
    const data2 = (await topup2.json()) as { sessionId: string; token: string };
    expect(data2.sessionId).toBe(data1.sessionId);

    // Expired token rejected on /balance and /topup/intent
    const expired = await signSessionToken(data2.sessionId, SECRET, {
      nowSeconds: now - 100,
      ttlSeconds: 10,
    });
    expect(
      (
        await app.request("/api/sessions/balance", {
          headers: { Authorization: `Bearer ${expired}` },
        })
      ).status
    ).toBe(401);
    expect(
      (
        await app.request("/api/sessions/topup/intent", {
          method: "POST",
          headers: { Authorization: `Bearer ${expired}` },
        })
      ).status
    ).toBe(401);

    // Spend all 3 credits on /api/paid (checking X-Nano402-Balance-Raw header)
    for (let i = 0; i < 3; i++) {
      const r = await app.request("/api/paid", {
        headers: { Authorization: `Bearer ${data2.token}` },
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("X-Nano402-Balance-Raw")).toBeTruthy();
    }
    expect(
      (
        await app.request("/api/paid", {
          headers: { Authorization: `Bearer ${data2.token}` },
        })
      ).status
    ).toBe(402);
  });

  it("maps RPC_ERROR to 503 with Retry-After and INVALID_PROOF to 400", async () => {
    const now = 1700000000;
    const rpc = new MockNanoRpcClient();
    const ledger = new InMemoryLedgerClient();
    const app = new Hono();
    app.route(
      "/api/sessions",
      createNano402SessionRoutes({
        payTo: MERCHANT,
        sessionSecret: SECRET,
        rpcClient: rpc,
        ledger,
        nowSeconds: () => now,
      })
    );

    const intentRes = await app.request("/api/sessions/topup/intent", {
      method: "POST",
    });
    const intent = (await intentRes.json()) as { intentToken: string; amountRaw: string };

    const badProof = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intentToken: intent.intentToken, hash: "bad" }),
    });
    expect(badProof.status).toBe(400);

    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, {
      block,
      amount: intent.amountRaw,
      infoError: "RPC down",
    });
    const rpcOutage = await app.request("/api/sessions/topup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ intentToken: intent.intentToken, hash }),
    });
    expect(rpcOutage.status).toBe(503);
    expect(rpcOutage.headers.get("Retry-After")).toBe("5");
  });
});
