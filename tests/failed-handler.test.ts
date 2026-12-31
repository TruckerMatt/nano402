import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  expressNano402,
  type ExpressLikeRequest,
  type ExpressLikeResponse,
} from "../src/adapters/express";
import {
  InMemoryLedgerClient,
  createDurableObjectLedgerClient,
  type LedgerClient,
} from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { signSessionToken } from "../src/session";
import { decodePaymentRequired, encodeBase64Json, xnoToRaw } from "../src/x402";
import { MERCHANT, createFakeLedgerNamespace, seedPayment } from "./fixtures";

const SECRET = "failed-handler-secret";
const NOW = 1700000000;
const PRICE_RAW = xnoToRaw("0.0001");

function setup(ledger: LedgerClient) {
  const rpc = new MockNanoRpcClient();
  const app = new Hono();
  const state = { mode: "ok" as "ok" | "throw" | "500", runs: 0, delivered: 0 };
  app.onError((_err, c) => c.json({ error: "boom" }, 500));
  for (const path of ["/paid", "/other"]) {
    app.get(
      path,
      nano402({
        priceXno: "0.0001",
        payTo: MERCHANT,
        sessionSecret: SECRET,
        rpcClient: rpc,
        ledger,
        nowSeconds: () => NOW,
      }),
      async (c) => {
        state.runs++;
        await Promise.resolve();
        if (state.mode === "throw") throw new Error("boom");
        if (state.mode === "500") return c.json({ error: "backend down" }, 500);
        state.delivered++;
        return c.json({ content: true });
      }
    );
  }
  const pay = async (path = "/paid") => {
    const res = await app.request(path);
    const pr = decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED")!);
    if (!pr.ok) throw new Error(pr.error);
    const accepted = pr.value.accepts[0];
    const { hash } = seedPayment(rpc, accepted.amount, { local_timestamp: String(NOW) });
    return encodeBase64Json({ x402Version: 2, accepted, payload: { hash } });
  };
  const send = (proof: string, path = "/paid") =>
    app.request(path, { headers: { "PAYMENT-SIGNATURE": proof } });
  return { app, state, pay, send };
}

const ledgers: Array<[string, () => LedgerClient]> = [
  ["in-memory", () => new InMemoryLedgerClient()],
  ["Durable Object", () => createDurableObjectLedgerClient(createFakeLedgerNamespace())],
];

describe.each(ledgers)("paid request whose handler fails (%s ledger)", (_name, newLedger) => {
  it.each(["throw", "500"] as const)("accepts the same proof again after a %s, once", async (mode) => {
    const { state, pay, send } = setup(newLedger());
    const proof = await pay();
    state.mode = mode;
    expect((await send(proof)).status).toBe(500);

    state.mode = "ok";
    const retry = await send(proof);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ content: true });
    expect((await send(proof)).status).toBe(409);
    expect(state.delivered).toBe(1);
  });

  it("gives one result when the proof is resubmitted many times at once", async () => {
    const { state, pay, send } = setup(newLedger());
    const proof = await pay();
    state.mode = "500";
    await send(proof);
    state.mode = "ok";
    const statuses = (await Promise.all(Array.from({ length: 8 }, () => send(proof)))).map(
      (r) => r.status
    );
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    expect(state.delivered).toBe(1);
  });

  it("does not let another challenge or another route use the failed payment", async () => {
    const { state, pay, send } = setup(newLedger());
    const proof = await pay();
    state.mode = "500";
    await send(proof);
    state.mode = "ok";
    expect((await send(proof, "/other")).status).toBe(402);
    const mine = JSON.parse(atob(await pay())) as { payload: { hash: string } };
    mine.payload.hash = (JSON.parse(atob(proof)) as typeof mine).payload.hash;
    expect((await send(btoa(JSON.stringify(mine)))).status).toBe(409);
  });

  it("stops after a few failures instead of running the handler for free forever", async () => {
    const { state, pay, send } = setup(newLedger());
    const proof = await pay();
    state.mode = "500";
    for (let i = 0; i < 10; i++) await send(proof);
    expect(state.runs).toBe(6);
    expect((await send(proof)).status).toBe(409);
  });

  it("gives a prepaid session its debit back", async () => {
    const ledger = newLedger();
    const { app, state } = setup(ledger);
    await ledger.credit("s1", PRICE_RAW.toString());
    const token = await signSessionToken("s1", SECRET, { nowSeconds: NOW, ttlSeconds: 60 });
    const call = () => app.request("/paid", { headers: { Authorization: `Bearer ${token}` } });
    state.mode = "throw";
    expect((await call()).status).toBe(500);
    expect((await ledger.balance("s1")).balanceRaw).toBe(PRICE_RAW.toString());
    state.mode = "ok";
    expect((await call()).status).toBe(200);
    expect((await ledger.balance("s1")).balanceRaw).toBe("0");
  });
});

describe("Express: paid request whose handler fails", () => {
  it("accepts the same proof again after a 500, once", async () => {
    const rpc = new MockNanoRpcClient();
    const mw = expressNano402({
      payTo: MERCHANT,
      priceXno: "0.0001",
      rpcClient: rpc,
      ledger: new InMemoryLedgerClient(),
      sessionSecret: SECRET,
      nowSeconds: () => NOW,
    });
    const call = async (handlerStatus: number, proof?: string) => {
      const listeners: Array<() => void> = [];
      const headers: Record<string, string> = {};
      let handled = false;
      const res = {
        statusCode: 200,
        setHeader: (k: string, v: string) => void (headers[k] = v),
        status(code: number) {
          res.statusCode = code;
          return res;
        },
        json: () => undefined,
        on: (event: string, fn: () => void) => void (event === "finish" && listeners.push(fn)),
      };
      const req = {
        method: "GET",
        originalUrl: "/paid",
        path: "/paid",
        headers: proof ? { "payment-signature": proof } : {},
      };
      await mw(req as ExpressLikeRequest, res as unknown as ExpressLikeResponse, () => {
        handled = true;
        res.statusCode = handlerStatus;
      });
      listeners.forEach((fn) => fn());
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { handled, status: res.statusCode, headers };
    };

    const pr = decodePaymentRequired((await call(200)).headers["PAYMENT-REQUIRED"]);
    if (!pr.ok) throw new Error(pr.error);
    const accepted = pr.value.accepts[0];
    const { hash } = seedPayment(rpc, accepted.amount, { local_timestamp: String(NOW) });
    const proof = encodeBase64Json({ x402Version: 2, accepted, payload: { hash } });

    expect((await call(500, proof)).handled).toBe(true);
    expect(await call(200, proof)).toMatchObject({ handled: true, status: 200 });
    expect(await call(200, proof)).toMatchObject({ handled: false, status: 409 });
  });
});
