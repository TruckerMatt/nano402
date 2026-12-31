import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expressNano402 } from "../src/adapters/express";
import {
  InMemoryLedgerClient,
  Nano402Ledger,
  createDurableObjectLedgerClient,
  type LedgerClient,
} from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { isPlaceholderSecret } from "../src/session";
import { createNano402SessionRoutes } from "../src/sessions-routes";
import { releaseFailedPayment } from "../src/settlement";
import { decodePaymentRequired, encodeBase64Json } from "../src/x402";
import { MERCHANT, createFakeDurableObjectState, seedPayment } from "./fixtures";

const SECRET = "lost-and-late-suite-0123456789";
const START = 1_800_000_000;

function durableLedger() {
  const { state, store } = createFakeDurableObjectState();
  const object = new Nano402Ledger(state);
  const seen: string[] = [];
  const client = createDurableObjectLedgerClient({
    idFromName: () => "x",
    get: () => ({
      fetch: (u: string, i?: RequestInit) => {
        seen.push(new URL(u).pathname);
        return object.fetch(new Request(u, i));
      },
    }),
  } as unknown as DurableObjectNamespace);
  return { client, object, store, seen };
}
const ledgers: Array<[string, () => { client: LedgerClient; prune: () => Promise<unknown> }]> = [
  [
    "in-memory",
    () => {
      const client = new InMemoryLedgerClient();
      return { client, prune: async () => client.pruneExpired() };
    },
  ],
  [
    "Durable Object",
    () => {
      const { client, object } = durableLedger();
      return { client, prune: () => object.alarm() };
    },
  ],
];

async function buy(app: Hono, rpc: MockNanoRpcClient, url = "http://shop.example/paid") {
  const res = await app.request(url);
  const pr = decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED")!);
  if (!pr.ok) throw new Error(pr.error);
  const accepted = pr.value.accepts[0];
  const { hash } = seedPayment(rpc, accepted.amount, {
    local_timestamp: String(Math.floor(Date.now() / 1000)),
  });
  return encodeBase64Json({ x402Version: 2, accepted, payload: { hash } });
}

describe.each(ledgers)("%s ledger", (_name, newLedger) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START * 1000);
  });
  afterEach(() => void vi.useRealTimers());

  it("answers identical top-ups sent at the same time with the same session", async () => {
    const { client: ledger } = newLedger();
    const rpc = new MockNanoRpcClient();
    const blockInfo = rpc.blockInfo.bind(rpc);
    // Slow enough for every request to pass the first replay check.
    rpc.blockInfo = async (hash) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return blockInfo(hash);
    };
    const app = createNano402SessionRoutes({
      payTo: MERCHANT,
      sessionSecret: SECRET,
      rpcClient: rpc,
      ledger,
    });
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const intent = (await (await post("/topup/intent", { amountXno: "0.001" })).json()) as {
      intentToken: string;
      amountRaw: string;
    };
    const { hash } = seedPayment(rpc, intent.amountRaw, { local_timestamp: String(START) });
    const replies = await Promise.all(
      Array.from({ length: 4 }, () => post("/topup", { intentToken: intent.intentToken, hash }))
    );
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const bodies = (await Promise.all(replies.map((r) => r.json()))) as Array<{ sessionId: string }>;
    expect(new Set(bodies.map((b) => b.sessionId)).size).toBe(1);
    expect((await ledger.balance(bodies[0].sessionId)).balanceRaw).toBe(intent.amountRaw);
  });

  it("still owes a result after an outage of days, but not forever", async () => {
    const { client: ledger, prune } = newLedger();
    const rpc = new MockNanoRpcClient();
    const app = new Hono();
    let broken = true;
    app.get(
      "/paid",
      nano402({ payTo: MERCHANT, sessionSecret: SECRET, rpcClient: rpc, ledger, priceXno: "0.0001" }),
      (c) => (broken ? c.json({}, 503) : c.json({ ok: true }))
    );
    const send = (proof: string) =>
      app.request("http://shop.example/paid", { headers: { "PAYMENT-SIGNATURE": proof } });
    const proofs = [await buy(app, rpc), await buy(app, rpc)];
    for (const proof of proofs) expect((await send(proof)).status).toBe(503);

    vi.setSystemTime((START + 3 * 86_400) * 1000);
    await prune();
    broken = false;
    expect((await send(proofs[0])).status).toBe(200);
    expect((await send(proofs[0])).status).toBe(402);

    vi.setSystemTime((START + 15 * 86_400) * 1000);
    await prune();
    expect((await send(proofs[1])).status).toBe(402);
  });

  it("applies a credit with an operation id once", async () => {
    const { client: ledger } = newLedger();
    expect(await ledger.credit("s", "5", "op")).toEqual({ balanceRaw: "5" });
    expect(await ledger.credit("s", "5", "op")).toEqual({ balanceRaw: "5", duplicate: true });
    await expect(ledger.credit("s", "6", "op")).rejects.toThrow("operationId");
    await expect(ledger.credit("other", "5", "op")).rejects.toThrow("operationId");
    await ledger.credit("s", "5");
    await ledger.credit("s", "5");
    expect((await ledger.balance("s")).balanceRaw).toBe("15");
  });
});

describe("a refund whose confirmation is lost", () => {
  const losing = (ledger: LedgerClient, idempotentCredit: boolean, losses = 1) => {
    const calls: unknown[] = [];
    const client = {
      ...Object.fromEntries(
        ["balance", "debit"].map((k) => [k, (ledger as never as Record<string, () => void>)[k].bind(ledger)])
      ),
      idempotentCredit,
      credit: async (...args: Parameters<LedgerClient["credit"]>) => {
        calls.push(args[2]);
        const result = await ledger.credit(...args);
        if (losses-- > 0) throw new Error("reply lost");
        return result;
      },
    } as unknown as LedgerClient;
    return { client, calls };
  };

  it("is tried three times with one id, or once if the ledger cannot tell", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const [idempotent, attempts] of [[true, 3], [false, 1]] as const) {
      const { client, calls } = losing(new InMemoryLedgerClient(), idempotent, 99);
      await releaseFailedPayment(client, { method: "session", sessionId: "s", costRaw: "7" });
      expect(calls).toHaveLength(attempts);
      expect(new Set(calls).size).toBe(1);
    }
    vi.restoreAllMocks();
  });

  it("is repeated only when the ledger can tell, and never paid twice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const idempotent of [true, false]) {
      const ledger = new InMemoryLedgerClient();
      await releaseFailedPayment(losing(ledger, idempotent).client, {
        method: "session",
        sessionId: "s",
        costRaw: "7",
      });
      expect((await ledger.balance("s")).balanceRaw).toBe("7");
    }
    vi.restoreAllMocks();
  });

  it("falls back once to a ledger object that still runs the old release", async () => {
    let credits = 0;
    const client = createDurableObjectLedgerClient({
      idFromName: () => "x",
      get: () => ({
        fetch: async (u: string) => {
          if (new URL(u).pathname !== "/credit") return Response.json({}, { status: 404 });
          credits++;
          throw new Error("reply lost");
        },
      }),
    } as unknown as DurableObjectNamespace);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await releaseFailedPayment(client, { method: "session", sessionId: "s", costRaw: "7" });
    vi.restoreAllMocks();
    expect(credits).toBe(1);
  });
});

describe("Express", () => {
  it("takes the payment back before it answers 500, so an immediate retry works", async () => {
    const rpc = new MockNanoRpcClient();
    const memory = new InMemoryLedgerClient();
    const mark = memory.markRedemptionFailed.bind(memory);
    memory.markRedemptionFailed = async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return mark(input);
    };
    const paywall = expressNano402({
      payTo: MERCHANT,
      priceXno: "0.0001",
      rpcClient: rpc,
      ledger: memory,
      sessionSecret: SECRET,
    });
    let status = 500;
    const server = createServer((req, raw) => {
      const res = Object.assign(raw as ServerResponse & { status(code: number): unknown }, {
        status: (code: number) => ((raw.statusCode = code), res),
        json: (body: unknown) => raw.end(JSON.stringify(body)),
      }) as never as Parameters<typeof paywall>[1];
      void paywall(req as never, res, () => {
        raw.statusCode = status;
        raw.end(JSON.stringify({ status }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/paid`;
      const pr = decodePaymentRequired((await fetch(url)).headers.get("PAYMENT-REQUIRED")!);
      if (!pr.ok) throw new Error(pr.error);
      const accepted = pr.value.accepts[0];
      const { hash } = seedPayment(rpc, accepted.amount);
      const headers = {
        "PAYMENT-SIGNATURE": encodeBase64Json({ x402Version: 2, accepted, payload: { hash } }),
      };
      const failed = await fetch(url, { headers });
      expect([failed.status, await failed.json()]).toEqual([500, { status: 500 }]);
      status = 200;
      expect((await fetch(url, { headers })).status).toBe(200);
      expect((await fetch(url, { headers })).status).toBe(409);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("two sites with the same secret and address", () => {
  const site = (rpc: MockNanoRpcClient, audience?: string) => {
    const app = new Hono();
    const common = {
      payTo: MERCHANT,
      sessionSecret: SECRET,
      rpcClient: rpc,
      ledger: new InMemoryLedgerClient(),
      audience,
    };
    app.get("/paid", nano402({ ...common, priceXno: "0.0001" }), (c) => c.json({}));
    app.route("/s", createNano402SessionRoutes(common));
    return app;
  };

  it.each([
    ["by host", undefined, undefined, "http://a.example", "http://b.example"],
    ["by configured name", "a", "b", "http://same.example", "http://same.example"],
  ])("cannot both use one payment (told apart %s)", async (_name, nameA, nameB, hostA, hostB) => {
    const rpc = new MockNanoRpcClient();
    const [a, b] = [site(rpc, nameA), site(rpc, nameB)];
    const proof = await buy(a, rpc, `${hostA}/paid`);
    const headers = { "PAYMENT-SIGNATURE": proof };
    expect((await b.request(`${hostB}/paid`, { headers })).status).toBe(402);
    expect((await a.request(`${hostA}/paid`, { headers })).status).toBe(200);

    const post = (app: Hono, url: string, body: unknown) =>
      app.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const intent = (await (await post(a, `${hostA}/s/topup/intent`, {})).json()) as {
      intentToken: string;
      amountRaw: string;
    };
    const { hash } = seedPayment(rpc, intent.amountRaw);
    const topup = { intentToken: intent.intentToken, hash };
    expect((await post(b, `${hostB}/s/topup`, topup)).status).toBe(402);
    expect((await post(a, `${hostA}/s/topup`, topup)).status).toBe(200);
  });
});

describe("secrets", () => {
  it("refuses examples and short values, but not random ones", () => {
    for (const bad of [
      "your-strong-random-secret",
      "replace-with-a-long-random-secret",
      "<random secret>",
      "<paste-32-random-bytes-here>",
      "example-secret-example-secret",
      "dev-secret-dev-secret",
      "test-secret-0123456789",
      "change_me_change_me_change_me",
      "k3J9xQ2",
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]) {
      expect(isPlaceholderSecret(bad), bad).toBe(true);
    }
    for (let i = 0; i < 200; i++) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      expect(isPlaceholderSecret(Buffer.from(bytes).toString("hex"))).toBe(false);
      expect(isPlaceholderSecret(Buffer.from(bytes).toString("base64"))).toBe(false);
    }
    expect(isPlaceholderSecret(undefined)).toBe(false);
  });

  it("creates a usable local secret once, without touching an existing one", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nano402-"));
    try {
      const script = path.resolve("scripts/init-dev-vars.mjs");
      execFileSync(process.execPath, [script, dir]);
      const first = readFileSync(path.join(dir, ".dev.vars"), "utf8");
      const secret = /SESSION_SECRET="([^"]+)"/.exec(first)![1];
      expect(secret.length).toBe(64);
      expect(isPlaceholderSecret(secret)).toBe(false);
      execFileSync(process.execPath, [script, dir]);
      expect(readFileSync(path.join(dir, ".dev.vars"), "utf8")).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
