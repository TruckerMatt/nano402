import { afterEach, beforeEach, describe, expect, it } from "vitest";
import app from "../src/index";
import { MockNanoRpcClient } from "../src/rpc";
import { decodePaymentRequired, encodeBase64Json, xnoToRaw } from "../src/x402";
import { MERCHANT, createFakeLedgerNamespace, installNodeFetch, seedPayment } from "./fixtures";

const PRICE_RAW = xnoToRaw("0.0001");

const newSite = (name: string) => ({
  NANO_RPC_URL: "https://rpc.mock.test",
  MERCHANT_NANO_ADDRESS: MERCHANT,
  SESSION_SECRET: `${name}-secret-that-is-long-enough`,
  NANO402_LEDGER: createFakeLedgerNamespace(),
});
type Site = ReturnType<typeof newSite>;

async function challenge(site: Site, path = "/api/paid") {
  const res = await app.request(path, {}, site);
  const pr = decodePaymentRequired(res.headers.get("PAYMENT-REQUIRED")!);
  if (!pr.ok) throw new Error(pr.error);
  return pr.value.accepts[0];
}

const redeem = (site: Site, accepted: Awaited<ReturnType<typeof challenge>>, hash: string) =>
  app.request(
    "/api/paid",
    {
      headers: {
        "PAYMENT-SIGNATURE": encodeBase64Json({
          x402Version: 2,
          accepted,
          payload: { hash, challengeId: accepted.extra?.challengeId },
        }),
      },
    },
    site
  );

describe("a payment belongs to one challenge of one site", () => {
  const rpc = new MockNanoRpcClient();
  let restore: () => void;
  beforeEach(() => {
    rpc.clear();
    restore = installNodeFetch(rpc);
  });
  afterEach(() => restore());

  it("does not let another visitor claim a payment by collecting challenges", async () => {
    const site = newSite("main");
    const victim = await challenge(site);
    const paid = seedPayment(rpc, victim.amount);

    // The attacker sees the amount on-chain and asks for challenges until one matches.
    for (let i = 0; i < 400; i++) {
      const mine = await challenge(site);
      expect(mine.amount).not.toBe(victim.amount);
      if (i === 0) {
        const stolen = await redeem(site, mine, paid.hash);
        expect(stolen.status).toBe(402);
        expect(((await stolen.json()) as { code: string }).code).toBe("AMOUNT_MISMATCH");
      }
    }
    expect((await redeem(site, victim, paid.hash)).status).toBe(200);
  });

  it("does not accept one payment on two sites that share a merchant address", async () => {
    const siteA = newSite("site-a");
    const siteB = newSite("site-b");
    const forA = await challenge(siteA);
    const paid = seedPayment(rpc, forA.amount);
    expect((await redeem(siteA, forA, paid.hash)).status).toBe(200);

    // Site B has its own ledger, so only the amount can stop the reuse.
    for (let i = 0; i < 400; i++) {
      const forB = await challenge(siteB);
      expect(forB.amount).not.toBe(forA.amount);
      if (i === 0) expect((await redeem(siteB, forB, paid.hash)).status).toBe(402);
    }
    // Nor can site A's challenge be shown to site B.
    expect((await redeem(siteB, forA, paid.hash)).status).toBe(402);
  });

  it("uses raw amounts on every live demo route, wall posts and top-ups included", async () => {
    const site = newSite("raw");
    const wall = await app.request(
      "/api/wall",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      },
      site
    );
    const wallPr = decodePaymentRequired(wall.headers.get("PAYMENT-REQUIRED")!);
    const intent = await app.request(
      "/api/sessions/topup/intent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amountXno: "0.0001" }),
      },
      site
    );
    const amounts = [
      (await challenge(site)).amount,
      wallPr.ok ? wallPr.value.accepts[0].amount : "0",
      ((await intent.json()) as { amountRaw: string }).amountRaw,
    ];
    for (const amount of amounts) {
      const offset = BigInt(amount) - PRICE_RAW;
      expect(offset > 0n && offset <= 10n ** 15n).toBe(true);
    }
  });
});
