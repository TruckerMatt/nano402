import { describe, expect, it } from "vitest";
import { HttpNanoRpcClient, MockNanoRpcClient, type BlockInfoResult } from "../src/rpc";
import { isWellFormedSignedBlock, verifyAndSettleNanoPayment, xnoToRaw } from "../src/x402";
import { MERCHANT, seedPayment } from "./fixtures";

const PRICE = xnoToRaw("0.0001");
const NOW = 1700000000;
const URLS = ["https://a.test", "https://b.test", "https://c.test"];
type Node = (body: { action: string; hash: string }, signal?: AbortSignal) => Promise<unknown>;

function setup(seenAt = NOW) {
  const rpc = new MockNanoRpcClient();
  const paid = seedPayment(rpc, PRICE, { local_timestamp: String(seenAt) });
  const honest: Node = async (b) =>
    b.action === "process" ? { hash: paid.hash } : rpc.blockInfo(b.hash);
  const claiming =
    (claim: (info: BlockInfoResult) => Partial<BlockInfoResult>): Node =>
    async (b) => {
      if (b.action === "process") return { hash: paid.hash };
      const info = await rpc.blockInfo(b.hash);
      return { ...info, ...claim(info) };
    };
  const hung: Node = (_b, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    });
  const late =
    (node: Node, ms = 5): Node =>
    async (b, signal) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return node(b, signal);
    };
  const verify = (nodes: Node[], proof: object = { hash: paid.hash }, minAgreement?: number) =>
    verifyAndSettleNanoPayment(
      new HttpNanoRpcClient(URLS.slice(0, nodes.length).join(","), {
        timeoutMs: 8000,
        minAgreement,
        fetchImpl: (async (url: string, init?: RequestInit) =>
          Response.json(
            await nodes[URLS.indexOf(url)](
              JSON.parse(String(init?.body)),
              init?.signal ?? undefined
            )
          )) as unknown as typeof fetch,
      }),
      proof,
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE,
        exactAmount: true,
        minBlockTimestamp: NOW,
        maxBlockAgeSeconds: 600,
        nowSeconds: () => NOW,
        confirmTimeoutMs: 20,
        confirmPollIntervalMs: 5,
      }
    );
  return { ...paid, honest, claiming, hung, late, verify };
}

/** Every order of the three nodes, because the first answers may decide. */
const orders = <T>([a, b, c]: [T, T, T]): T[][] => [
  [a, b, c],
  [b, a, c],
  [b, c, a],
];

describe("one faulty node of three cannot refuse a good payment", () => {
  it.each<[string, (info: BlockInfoResult) => Partial<BlockInfoResult>]>([
    ["a broken timestamp", () => ({ local_timestamp: "1" })],
    ["a timestamp a day early", () => ({ local_timestamp: String(NOW - 86_400) })],
    ["a timestamp in the future", () => ({ local_timestamp: "99999999999" })],
    ["no timestamp", () => ({ local_timestamp: undefined })],
    ["another subtype", () => ({ subtype: "receive" })],
    [
      "another block type",
      (info) => ({ contents: { ...info.contents, type: "send" } as unknown as BlockInfoResult["contents"] }),
    ],
    ["another amount", () => ({ amount: "1" })],
    ["no confirmation", () => ({ confirmed: "false" })],
    ["other contents", (info) => ({ contents: { ...info.contents, balance: "5" } as BlockInfoResult["contents"] })],
    ["an error", () => ({ error: "Block not found", contents: undefined })],
  ])("%s", async (_name, claim) => {
    const t = setup();
    const faulty = t.claiming(claim);
    for (const nodes of orders<Node>([faulty, t.honest, t.honest])) {
      expect(await t.verify(nodes)).toMatchObject({ valid: true });
    }
    // Also when the faulty node answers first and an honest one is slow.
    expect(await t.verify([faulty, t.honest, t.late(t.honest)])).toMatchObject({ valid: true });
  });

  it("ignores the subtype claim of a single trusted node too", async () => {
    const t = setup();
    expect(await t.verify([t.claiming(() => ({ subtype: "receive" }))])).toMatchObject({
      valid: true,
    });
  });
});

describe("one faulty node of three cannot make a bad payment good", () => {
  it("cannot make an old payment look new, however fast it answers", async () => {
    const t = setup(NOW - 5000);
    const lying = t.claiming(() => ({ local_timestamp: String(NOW) }));
    for (const nodes of [
      ...orders<Node>([lying, t.honest, t.honest]),
      [lying, t.honest, t.late(t.honest)],
      [lying, t.late(t.honest), t.late(t.honest, 10)],
    ]) {
      expect(await t.verify(nodes)).toMatchObject({ valid: false, code: "BLOCK_TOO_OLD" });
    }
  });

  it("asks for a retry when the timestamps differ and the third node is away", async () => {
    const t = setup();
    const down: Node = async () => {
      throw new TypeError("offline");
    };
    const early = t.claiming(() => ({ local_timestamp: String(NOW - 86_400) }));
    expect(await t.verify([early, t.honest, down])).toMatchObject({
      valid: false,
      code: "TIMESTAMP_MISSING",
    });
  });

  it("cannot confirm a payment on its own", async () => {
    const t = setup();
    const unconfirmed = t.claiming(() => ({ confirmed: "false" }));
    for (const nodes of orders<Node>([t.honest, unconfirmed, unconfirmed])) {
      expect(await t.verify(nodes)).toMatchObject({ valid: false, code: "NOT_CONFIRMED" });
    }
  });
});

describe("a node that hangs", () => {
  it("does not hold up the check once the others agree", async () => {
    const t = setup();
    for (const nodes of orders<Node>([t.hung, t.honest, t.honest])) {
      const start = performance.now();
      expect(await t.verify(nodes)).toMatchObject({ valid: true });
      expect(performance.now() - start).toBeLessThan(500);
    }
  });

  it("does not hold up a broadcast for more than a moment", async () => {
    const t = setup();
    const start = performance.now();
    expect(await t.verify([t.hung, t.honest, t.honest], { block: t.block })).toMatchObject({
      valid: true,
    });
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe("a broadcast", () => {
  it.each<[string, (hash: string) => object]>([
    ["falsely says that it has the block", () => ({ error: "Old block" })],
    ["returns the right hash without publishing it", (hash) => ({ hash })],
  ])("reaches the other nodes when the first one %s", async (_name, reply) => {
    const t = setup();
    const reached: string[] = [];
    const rpc = new HttpNanoRpcClient(URLS.join(","), {
      fetchImpl: (async (url: string) => {
        reached.push(url);
        return Response.json(url === URLS[0] ? reply(t.hash) : { hash: t.hash });
      }) as unknown as typeof fetch,
    });
    await rpc.process(t.block);
    expect(reached).toEqual(URLS);
  });
});

describe("blocks of another type", () => {
  it("do not count, although the hash does not cover the type", async () => {
    const t = setup();
    const legacy = t.claiming(
      (info) => ({ contents: { ...info.contents, type: "send" } as unknown as BlockInfoResult["contents"] })
    );
    expect(await t.verify([legacy, t.honest])).toMatchObject({ valid: false });
    expect(isWellFormedSignedBlock(t.block)).toBe(true);
    expect(isWellFormedSignedBlock({ ...t.block, type: "send" })).toBe(false);
  });
});
