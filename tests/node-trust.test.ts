import { describe, expect, it } from "vitest";
import { publicKeyToNanoAddress } from "../src/blake2b";
import {
  HttpNanoRpcClient,
  MockNanoRpcClient,
  createMockSendBlock,
  type BlockInfoResult,
  type NanoRpcClient,
} from "../src/rpc";
import { verifyAndSettleNanoPayment, xnoToRaw } from "../src/x402";
import { MERCHANT, OTHER, PAYER, REP, seedPayment } from "./fixtures";

const PRICE = xnoToRaw("0.0001");
const NOW = 1700000000;
const verify = (rpc: NanoRpcClient, proof: Parameters<typeof verifyAndSettleNanoPayment>[1]) =>
  verifyAndSettleNanoPayment(rpc, proof, {
    expectedPayTo: MERCHANT,
    expectedRawAmount: PRICE,
    exactAmount: true,
    minBlockTimestamp: NOW,
    maxBlockAgeSeconds: 600,
    nowSeconds: () => NOW,
    confirmTimeoutMs: 20,
    confirmPollIntervalMs: 5,
  });

/** Lets a test rewrite what the node says about any block. */
function lying(
  rpc: MockNanoRpcClient,
  lie: (hash: string, info: BlockInfoResult) => BlockInfoResult
): NanoRpcClient {
  return {
    process: (block) => rpc.process(block),
    blockInfo: async (hash) => lie(hash, await rpc.blockInfo(hash)),
  };
}

describe("a node's claims are checked against the block hashes", () => {
  it("rejects a made-up payment for a hash that is not the block's hash", async () => {
    const rpc = new MockNanoRpcClient();
    const { block } = createMockSendBlock({
      account: PAYER,
      representative: REP,
      payTo: MERCHANT,
      amountRaw: PRICE,
    });
    rpc.registerValidBlock("AB".repeat(32), {
      block,
      amount: PRICE.toString(),
      local_timestamp: String(NOW),
    });
    expect((await verify(rpc, { hash: "AB".repeat(32) })).valid).toBe(false);
  });

  it.each([
    ["amount", PRICE - 1n, MERCHANT, "AMOUNT_MISMATCH"],
    ["destination", PRICE, OTHER, "DESTINATION_MISMATCH"],
  ])("ignores a false %s", async (_field, amount, payTo, code) => {
    const rpc = new MockNanoRpcClient();
    const { hash } = seedPayment(rpc, amount, { local_timestamp: String(NOW) }, payTo);
    const node = lying(rpc, (_hash, info) => ({
      ...info,
      amount: PRICE.toString(),
      contents: { ...info.contents, link_as_account: MERCHANT } as BlockInfoResult["contents"],
    }));
    expect(await verify(node, { hash })).toMatchObject({ valid: false, code });
  });

  it("rejects a false balance of the previous block", async () => {
    const rpc = new MockNanoRpcClient();
    const { block, hash } = seedPayment(rpc, 1n, { local_timestamp: String(NOW) });
    const inflated = (BigInt(block.balance) + PRICE).toString();
    const node = lying(rpc, (h, info) =>
      h === block.previous
        ? {
            ...info,
            balance: inflated,
            contents: { ...info.contents, balance: inflated } as BlockInfoResult["contents"],
          }
        : { ...info, amount: PRICE.toString() }
    );
    expect((await verify(node, { hash })).valid).toBe(false);
  });

  it("does not broadcast a block that pays someone else or the wrong amount", async () => {
    const rpc = new MockNanoRpcClient();
    let broadcasts = 0;
    const node: NanoRpcClient = {
      process: (b) => (broadcasts++, rpc.process(b)),
      blockInfo: (h) => rpc.blockInfo(h),
    };
    for (const { block } of [seedPayment(rpc, PRICE, {}, OTHER), seedPayment(rpc, PRICE - 1n)]) {
      expect((await verify(node, { block })).valid).toBe(false);
    }
    expect(broadcasts).toBe(0);
  });

  it("treats an unclear broadcast as unknown and looks the block up by its own hash", async () => {
    for (const error of ["Old block", "timeout", "HTTP 502"]) {
      const rpc = new MockNanoRpcClient();
      const { block, hash } = seedPayment(rpc, PRICE, { local_timestamp: String(NOW) });
      rpc.setFailProcess(error);
      expect(await verify(rpc, { block })).toMatchObject({ valid: true, hash });

      const missing = lying(rpc, (h, info) => (h === hash ? { error: "Block not found" } : info));
      expect(await verify(missing, { block })).toMatchObject({ valid: false, code: "RPC_ERROR" });
    }
  });
});

describe("several RPC nodes", () => {
  const urls = ["https://a.test", "https://b.test", "https://c.test"];
  const honest = () => {
    const rpc = new MockNanoRpcClient();
    const paid = seedPayment(rpc, PRICE, { local_timestamp: String(NOW) });
    return { rpc, ...paid };
  };
  type Node = (body: { action: string; hash: string }) => Promise<unknown>;
  const clientFor = (nodes: Node[], minAgreement?: number, called: string[] = []) =>
    new HttpNanoRpcClient(urls.slice(0, nodes.length).join(","), {
      minAgreement,
      fetchImpl: (async (url: string, init?: RequestInit) => {
        called.push(url);
        const reply = await nodes[urls.indexOf(url)](JSON.parse(String(init?.body)));
        return Response.json(reply);
      }) as unknown as typeof fetch,
    });
  const down: Node = async () => {
    throw new TypeError("offline");
  };

  it("does not accept a payment that only one node confirms", async () => {
    const { rpc, hash } = honest();
    const says: Node = async (b) => rpc.blockInfo(b.hash);
    const unconfirmed: Node = async (b) => ({ ...(await rpc.blockInfo(b.hash)), confirmed: "false" });
    const unknown: Node = async () => ({ error: "Block not found" });
    for (const nodes of [
      [says, unknown],
      [says, down],
      [says, unconfirmed],
      [says, unknown, unknown],
    ]) {
      expect((await verify(clientFor(nodes), { hash })).valid).toBe(false);
    }
    for (const nodes of [
      [says, says],
      [says, says, down],
      [says, says, unknown],
      [unconfirmed, says, says],
    ]) {
      expect((await verify(clientFor(nodes), { hash })).valid).toBe(true);
    }
  });

  it("uses the oldest timestamp, so one node cannot make an old payment look new", async () => {
    const { rpc, hash } = honest();
    const at = (ts: number): Node => async (b) => ({
      ...(await rpc.blockInfo(b.hash)),
      local_timestamp: String(ts),
    });
    expect(await verify(clientFor([at(NOW), at(NOW - 5000)]), { hash })).toMatchObject({
      valid: false,
      code: "BLOCK_TOO_OLD",
    });
  });

  it("asks one node only when told to, and rejects impossible settings", async () => {
    const { rpc, hash } = honest();
    const says: Node = async (b) => rpc.blockInfo(b.hash);
    expect((await verify(clientFor([says, down], 1), { hash })).valid).toBe(true);
    expect(() => clientFor([says, says], 3)).toThrow();
    expect(() => clientFor([says, says], 0)).toThrow();
    // The same URL twice is one node, not two.
    expect(() => new HttpNanoRpcClient("https://a.test,https://a.test", { minAgreement: 2 })).toThrow();
  });

  it("calls a broadcast rejected only when every node refused it", async () => {
    const { block } = honest();
    const refuse: Node = async () => ({ error: "Bad signature" });
    const wrongHash: Node = async () => ({ hash: "0".repeat(64) });
    expect((await clientFor([refuse, refuse]).process(block)).rejected).toBe(true);
    expect((await clientFor([refuse, down]).process(block)).rejected).not.toBe(true);
    expect((await clientFor([wrongHash]).process(block)).hash).toBeUndefined();
  });
});

describe("payer address", () => {
  it("is taken from the hashed block", async () => {
    const rpc = new MockNanoRpcClient();
    const { hash } = seedPayment(rpc, PRICE, {
      local_timestamp: String(NOW),
      block_account: publicKeyToNanoAddress("44".repeat(32)),
    });
    const res = await verify(rpc, { hash });
    expect(res.payer === undefined || res.payer === PAYER).toBe(true);
  });
});
