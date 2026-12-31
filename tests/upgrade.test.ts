import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Nano402Ledger, createDurableObjectLedgerClient } from "../src/ledger-do";
import { nano402 } from "../src/middleware";
import { MockNanoRpcClient } from "../src/rpc";
import { createNano402SessionRoutes } from "../src/sessions-routes";
import { decodePaymentRequired, encodeBase64Json } from "../src/x402";
import { MERCHANT, createFakeDurableObjectState, seedPayment } from "./fixtures";
import * as old from "./legacy/release-87369c3.mjs";

const START = 1_800_000_000;
const SECRET = "upgrade-suite-0123456789abcdef";

/** The old and the new release on the same Durable Object storage and the same Nano network. */
function setup() {
  const { state, store } = createFakeDurableObjectState();
  const rpc = new MockNanoRpcClient();
  const namespace = (ledger: { fetch(request: Request): Promise<Response> }) =>
    ({
      idFromName: () => "x",
      get: () => ({ fetch: (u: string, i?: RequestInit) => ledger.fetch(new Request(u, i)) }),
    }) as unknown as DurableObjectNamespace;
  const build = (
    Ledger: typeof old.Nano402Ledger,
    client: (ns: DurableObjectNamespace) => unknown,
    paywall: (config: never) => ReturnType<typeof nano402>,
    routes: (config: never) => unknown
  ) => {
    const object = new Ledger(state);
    const config = {
      payTo: MERCHANT,
      sessionSecret: SECRET,
      rpcClient: rpc,
      ledger: client(namespace(object)),
    };
    const app = new Hono();
    app.get("/paid", paywall({ ...config, priceXno: "0.0001" } as never), (c) =>
      c.json({ content: true })
    );
    app.route("/s", routes(config as never) as Hono);
    return { app, alarm: () => object.alarm() };
  };
  return {
    rpc,
    store,
    before: build(
      old.Nano402Ledger,
      old.createDurableObjectLedgerClient,
      old.nano402 as never,
      old.createNano402SessionRoutes
    ),
    after: build(
      Nano402Ledger,
      createDurableObjectLedgerClient,
      nano402 as never,
      createNano402SessionRoutes
    ),
  };
}
type Release = ReturnType<typeof setup>["before"];

const at = (seconds: number) => vi.setSystemTime((START + seconds) * 1000);
const post = (release: Release, path: string, body: unknown) =>
  release.app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** Pays an invoice / a top-up intent of `issuer`; returns a function that hands it in. */
const purchases = {
  async invoice(rpc: MockNanoRpcClient, issuer: Release) {
    const res = await issuer.app.request("/paid");
    const pr = decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED")!);
    if (!pr.ok) throw new Error(pr.error);
    const accepted = pr.value.accepts[0];
    const { hash } = seedPayment(rpc, accepted.amount, {
      local_timestamp: String(Math.floor(Date.now() / 1000)),
    });
    const proof = encodeBase64Json({ x402Version: 2, accepted, payload: { hash } });
    return (release: Release) =>
      release.app.request("/paid", { headers: { "PAYMENT-SIGNATURE": proof } });
  },
  async "top-up"(rpc: MockNanoRpcClient, issuer: Release) {
    const intent = (await (await post(issuer, "/s/topup/intent", { amountXno: "0.001" })).json()) as {
      intentToken: string;
      amountRaw: string;
    };
    const { hash } = seedPayment(rpc, intent.amountRaw, {
      local_timestamp: String(Math.floor(Date.now() / 1000)),
    });
    return (release: Release) =>
      post(release, "/s/topup", { intentToken: intent.intentToken, hash });
  },
};

describe.each(["invoice", "top-up"] as const)("upgrade with a used %s in storage", (kind) => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at(0);
  });
  afterEach(() => void vi.useRealTimers());

  const blocks = (store: Map<string, unknown>) =>
    [...store.keys()].filter((key) => key.startsWith("block:"));
  const balances = (store: Map<string, unknown>) =>
    [...store.keys()].filter((key) => key.startsWith("bal:"));

  it("refuses it when the old release had already forgotten the block", async () => {
    const { rpc, store, before, after } = setup();
    const use = await purchases[kind](rpc, before);
    expect((await use(before)).status).toBe(200);
    at(3601);
    await before.alarm();
    expect(blocks(store)).toHaveLength(0);
    const again = await use(after);
    expect(again.status).toBe(402);
    expect(((await again.json()) as { code: string }).code).toBe("CHALLENGE_EXPIRED");
    expect(balances(store).length).toBeLessThanOrEqual(1);
  });

  it("does not forget a block that the old release stored for one hour only", async () => {
    const { rpc, store, before, after } = setup();
    const use = await purchases[kind](rpc, before);
    expect((await use(before)).status).toBe(200);
    at(3601);
    await after.alarm();
    expect(blocks(store)).toHaveLength(1);
    // Right after the change of release the payment is known as used. (Topping up again answers
    // like the first time only for records that name their session, which old ones do not.)
    expect((await use(after)).status).not.toBe(200);
    at(8 * 86_400);
    await after.alarm();
    expect(blocks(store)).toHaveLength(0);
  });

  it("finishes a payment that was open during the upgrade, once", async () => {
    const { rpc, before, after } = setup();
    const use = await purchases[kind](rpc, before);
    at(60);
    expect((await use(after)).status).toBe(200);
    expect((await use(before)).status).toBe(409);
  });

  it("still accepts a payment of the new release up to an hour late, once", async () => {
    const { rpc, store, after } = setup();
    const use = await purchases[kind](rpc, after);
    at(3500);
    expect((await use(after)).status).toBe(200);
    at(3700);
    await after.alarm();
    const again = await use(after);
    expect(again.status).toBe(kind === "invoice" ? 409 : 200);
    expect(blocks(store)).toHaveLength(1);
    expect(balances(store)).toHaveLength(kind === "invoice" ? 0 : 1);
  });
});
