import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { expressNano402Sessions } from "../src/adapters/express";
import {
  InMemoryLedgerClient,
  createDurableObjectLedgerClient,
  type LedgerClient,
} from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { signSessionToken } from "../src/session";
import { createNano402SessionRoutes } from "../src/sessions-routes";
import { MERCHANT, createFakeLedgerNamespace, seedPayment } from "./fixtures";

const SECRET = "renewal-secret-that-is-long";
const NOW = 1700000000;
const DAY = 86_400;

const ledgers: Array<[string, () => LedgerClient]> = [
  ["in-memory", () => new InMemoryLedgerClient()],
  ["Durable Object", () => createDurableObjectLedgerClient(createFakeLedgerNamespace())],
];

describe.each(ledgers)("session renewal (%s ledger)", (_name, newLedger) => {
  function setup() {
    const ledger = newLedger();
    const rpc = new MockNanoRpcClient();
    const app = new Hono();
    const common = {
      payTo: MERCHANT,
      sessionSecret: SECRET,
      rpcClient: rpc,
      ledger,
      nowSeconds: () => NOW,
    };
    app.route("/s", createNano402SessionRoutes(common));
    app.get("/paid", nano402({ ...common, priceXno: "0.0001" }), (c) => c.json({ ok: true }));
    const renew = (token?: string) =>
      app.request("/s/renew", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
    return { app, ledger, rpc, renew };
  }
  const tokenExpired = (secondsAgo: number, secret = SECRET, sid = "s1") =>
    signSessionToken(sid, secret, { nowSeconds: NOW - secondsAgo - 60, ttlSeconds: 60 });

  it("swaps a recently expired token for one that spends the same balance", async () => {
    const { app, ledger, renew } = setup();
    await ledger.credit("s1", (10n ** 27n).toString());
    const old = await tokenExpired(DAY);
    const auth = (t: string) => ({ headers: { Authorization: `Bearer ${t}` } });
    expect((await app.request("/paid", auth(old))).status).toBe(402);
    const res = await renew(old);
    expect(res.status).toBe(200);
    const { token, sessionId } = (await res.json()) as { token: string; sessionId: string };
    expect(sessionId).toBe("s1");
    expect((await app.request("/paid", auth(token))).status).toBe(200);
  });

  it("refuses forged, missing, too old and revoked tokens", async () => {
    const { app, ledger, renew } = setup();
    await ledger.credit("s1", (10n ** 27n).toString());
    expect((await renew()).status).toBe(401);
    expect((await renew("s1.forged")).status).toBe(401);
    expect((await renew(await tokenExpired(DAY, "another-secret-that-is-long"))).status).toBe(401);
    expect((await renew(await tokenExpired(31 * DAY))).status).toBe(401);
    const [body, mac] = (await tokenExpired(DAY)).split(".");
    const other = (await tokenExpired(DAY, SECRET, "s2")).split(".")[0];
    expect(body).not.toBe(other);
    expect((await renew(`${other}.${mac}`)).status).toBe(401);

    await ledger.revokeSession!("s1");
    expect((await renew(await tokenExpired(DAY))).status).toBe(401);
    const live = await signSessionToken("s1", SECRET, { nowSeconds: NOW, ttlSeconds: 60 });
    expect((await renew(live)).status).toBe(401);
    for (const path of ["/paid", "/s/balance"]) {
      const res = await app.request(path, { headers: { Authorization: `Bearer ${live}` } });
      expect([401, 402]).toContain(res.status);
    }
  });

  it("returns a repeated top-up without crediting it twice", async () => {
    const { app, ledger, rpc } = setup();
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const intent = (await (await post("/s/topup/intent", { amountXno: "0.001" })).json()) as {
      intentToken: string;
      amountRaw: string;
    };
    const { hash } = seedPayment(rpc, intent.amountRaw, { local_timestamp: String(NOW) });
    const body = { intentToken: intent.intentToken, hash };
    const first = (await (await post("/s/topup", body)).json()) as { sessionId: string };
    const second = await post("/s/topup", body);
    expect(second.status).toBe(200);
    expect(((await second.json()) as { sessionId: string }).sessionId).toBe(first.sessionId);
    expect((await ledger.balance(first.sessionId)).balanceRaw).toBe(intent.amountRaw);

    // Somebody else who saw the hash on-chain has another intent and gets nothing.
    const theirs = (await (await post("/s/topup/intent", { amountXno: "0.001" })).json()) as {
      intentToken: string;
    };
    expect((await post("/s/topup", { intentToken: theirs.intentToken, hash })).status).not.toBe(200);
  });

  it("limits the size of an intent body", async () => {
    const { app } = setup();
    const res = await app.request("/s/topup/intent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountXno: "1".repeat(1_000_000) }),
    });
    expect(res.status).toBe(413);
  });
});

describe("Express session routes", () => {
  it("serves top-up information and renewal", async () => {
    const ledger = new InMemoryLedgerClient();
    await ledger.credit("s1", "500");
    const routes = expressNano402Sessions({
      payTo: MERCHANT,
      sessionSecret: SECRET,
      ledger,
      nowSeconds: () => NOW,
    });
    const call = async (method: string, path: string, headers: Record<string, string> = {}) => {
      let status = 200;
      let body: unknown;
      const res = {
        setHeader: () => undefined,
        status(code: number) {
          status = code;
          return res;
        },
        json: (b: unknown) => void (body = b),
      };
      let nexted = false;
      await routes({ method, path, headers }, res, () => (nexted = true));
      return { status, body, nexted };
    };
    expect((await call("GET", "/topup")).body).toMatchObject({ payTo: MERCHANT });
    const token = await signSessionToken("s1", SECRET, { nowSeconds: NOW - DAY, ttlSeconds: 60 });
    expect(await call("POST", "/renew", { authorization: `Bearer ${token}` })).toMatchObject({
      status: 200,
      body: { sessionId: "s1", balanceRaw: "500" },
    });
    expect((await call("GET", "/unknown")).nexted).toBe(true);
  });
});
