import { describe, it, expect } from "vitest";
import { MockNanoRpcClient } from "../src/rpc";
import {
  RAW_PER_XNO,
  buildPaymentRequired,
  decodeBase64Json,
  decodePaymentRequired,
  decodePaymentResponse,
  decodePaymentSignature,
  encodeBase64Json,
  encodePaymentRequired,
  encodePaymentResponse,
  isValidBlockHash,
  isValidNanoAddress,
  nanoAddressToKeyHex,
  normalizeNanoAddress,
  rawToXno,
  resolveCandidateBlockHash,
  verifyAndSettleNanoPayment,
  xnoToRaw,
} from "../src/x402";
import { MERCHANT, MERCHANT_XRB, OTHER, PAYER, REP, makeValidBlock, seedPayment } from "./fixtures";

const HASH_A = "A".repeat(64);
const PRICE_RAW = xnoToRaw("0.0001");

describe("xnoToRaw / rawToXno", () => {
  it("converts exact XNO decimal values to raw bigint", () => {
    expect(xnoToRaw("0")).toBe(0n);
    expect(xnoToRaw("1")).toBe(RAW_PER_XNO);
    expect(xnoToRaw("0.0001")).toBe(10n ** 26n);
    expect(xnoToRaw(`0.${"0".repeat(29)}1`)).toBe(1n);
    expect(xnoToRaw("12.345")).toBe(12n * RAW_PER_XNO + 345n * 10n ** 27n);
  });

  it("rejects invalid XNO inputs", () => {
    expect(() => xnoToRaw("")).toThrow();
    expect(() => xnoToRaw("-1")).toThrow();
    expect(() => xnoToRaw("abc")).toThrow();
    expect(() => xnoToRaw("1.2.3")).toThrow();
    expect(() => xnoToRaw(`0.${"1".repeat(31)}`)).toThrow();
  });

  it("converts raw back to exact XNO decimal string", () => {
    expect(rawToXno(0n)).toBe("0");
    expect(rawToXno(RAW_PER_XNO)).toBe("1");
    expect(rawToXno(10n ** 26n)).toBe("0.0001");
    expect(rawToXno("1")).toBe(`0.${"0".repeat(29)}1`);
    expect(() => rawToXno("-5")).toThrow();
    expect(() => rawToXno("1.5")).toThrow();
  });
});

describe("address and hash helpers", () => {
  it("validates checksums and normalizes Nano addresses", () => {
    expect(isValidNanoAddress(MERCHANT)).toBe(true);
    expect(isValidNanoAddress(MERCHANT_XRB)).toBe(true);
    expect(isValidNanoAddress("nano_YOUR_ADDRESS_HERE")).toBe(false);
    expect(isValidNanoAddress(`nano_3${"1".repeat(59)}`)).toBe(false);
    expect(normalizeNanoAddress(MERCHANT_XRB)).toBe(MERCHANT);
    expect(normalizeNanoAddress(MERCHANT)).toBe(MERCHANT);
  });

  it("validates 64-character hex block hashes", () => {
    expect(isValidBlockHash(HASH_A)).toBe(true);
    expect(isValidBlockHash("deadbeef".repeat(8))).toBe(true);
    expect(isValidBlockHash("short")).toBe(false);
    expect(isValidBlockHash("Z".repeat(64))).toBe(false);
  });
});

describe("base64 JSON and x402 v2 header codecs", () => {
  it("round-trips UTF-8 JSON including multibyte characters and base64url", () => {
    const original = { msg: "Pay with Nano ⚡ — €0.01", amount: "100" };
    const encoded = encodeBase64Json(original);
    expect(decodeBase64Json<typeof original>(encoded)).toEqual({
      ok: true,
      value: original,
    });

    const base64url = encoded
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(decodeBase64Json<typeof original>(base64url)).toEqual({
      ok: true,
      value: original,
    });
  });

  it("rejects malformed base64 headers", () => {
    expect(decodeBase64Json("").ok).toBe(false);
    expect(decodeBase64Json("!!!not-base64!!!").ok).toBe(false);
  });

  it("round-trips PaymentRequired and SettleResponse and validates accepts[] entries", () => {
    const pr = buildPaymentRequired({
      resource: { url: "https://example.com/api/paid", mimeType: "application/json" },
      payTo: MERCHANT_XRB,
      amountRaw: PRICE_RAW,
      challengeId: "chal-123",
      expiresAt: 1700000120,
      exactAmount: true,
    });

    expect(pr.x402Version).toBe(2);
    expect(pr.accepts[0].payTo).toBe(MERCHANT);
    expect(pr.accepts[0].extra?.exactAmount).toBe(true);

    const decodedPr = decodePaymentRequired(encodePaymentRequired(pr));
    expect(decodedPr.ok).toBe(true);

    // Rejects hex string in buildPaymentRequired
    expect(() =>
      buildPaymentRequired({
        resource: { url: "https://example.com" },
        payTo: MERCHANT,
        amountRaw: "0x10",
      })
    ).toThrow();

    // Rejects invalid accepts[] entry (negative amount or bad payTo checksum)
    const badAmount = encodeBase64Json({
      x402Version: 2,
      resource: { url: "https://example.com" },
      accepts: [
        {
          scheme: "exact",
          network: "nano:mainnet",
          asset: "XNO",
          amount: "-100",
          payTo: MERCHANT,
          maxTimeoutSeconds: 120,
        },
      ],
    });
    expect(decodePaymentRequired(badAmount).ok).toBe(false);

    const badPayTo = encodeBase64Json({
      x402Version: 2,
      resource: { url: "https://example.com" },
      accepts: [
        {
          scheme: "exact",
          network: "nano:mainnet",
          asset: "XNO",
          amount: "100",
          payTo: `nano_3${"1".repeat(59)}`,
          maxTimeoutSeconds: 120,
        },
      ],
    });
    expect(decodePaymentRequired(badPayTo).ok).toBe(false);

    const respHeader = encodePaymentResponse({
      success: true,
      transaction: HASH_A,
      network: "nano:mainnet",
      payer: PAYER,
    });
    expect(decodePaymentResponse(respHeader)).toEqual({
      ok: true,
      value: {
        success: true,
        transaction: HASH_A,
        network: "nano:mainnet",
        payer: PAYER,
      },
    });
  });

  it("rejects wrong x402Version in PAYMENT-SIGNATURE", () => {
    const bad = encodeBase64Json({ x402Version: 1, accepted: {}, payload: {} });
    expect(decodePaymentSignature(bad).ok).toBe(false);
  });
});

describe("verifyAndSettleNanoPayment", () => {
  it("verifies a confirmed signed send block", async () => {
    const rpc = new MockNanoRpcClient();
    const now = 1700000000;
    const { block, hash } = seedPayment(rpc, PRICE_RAW.toString(), {
      local_timestamp: now.toString(),
    });

    const result = await verifyAndSettleNanoPayment(
      rpc,
      { block },
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE_RAW,
        minBlockTimestamp: now,
        maxBlockAgeSeconds: 600,
        nowSeconds: () => now,
      }
    );

    expect(result).toEqual({
      valid: true,
      hash,
      payer: PAYER,
      amountRaw: PRICE_RAW.toString(),
      confirmed: true,
    });
  });

  it("enforces exactAmount when enabled", async () => {
    const rpc = new MockNanoRpcClient();
    const { block, hash } = seedPayment(rpc, (PRICE_RAW + 1n).toString());

    const mismatch = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW, exactAmount: true }
    );
    expect(mismatch.valid).toBe(false);
    expect(mismatch.code).toBe("AMOUNT_MISMATCH");

    const exact = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE_RAW + 1n,
        exactAmount: true,
      }
    );
    expect(exact.valid).toBe(true);
  });

  it("rejects proof.hash mismatch when rpc.process returns a different hash", async () => {
    const rpc = new MockNanoRpcClient();
    const { block, hash } = makeValidBlock();
    rpc.registerValidBlock(hash, { block, amount: PRICE_RAW.toString() });

    const res = await verifyAndSettleNanoPayment(
      rpc,
      { block, hash: "F".repeat(64) },
      { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
    );
    expect(res.valid).toBe(false);
    expect(res.code).toBe("BLOCK_MISMATCH");
  });

  it("handles Old block WITHOUT proof.hash by computing state block hash locally", async () => {
    const rpc = new MockNanoRpcClient();
    const { block, hash } = seedPayment(rpc, PRICE_RAW.toString(), {
      alreadyExistsOnProcess: true, alreadyExistsError: "Old block",
    });

    const result = await verifyAndSettleNanoPayment(
      rpc,
      { block },
      { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
    );

    expect(result.valid).toBe(true);
    expect(result.hash).toBe(hash);
  });

  it("rejects Old block when contents (including representative) do not match", async () => {
    const rpc = new MockNanoRpcClient();
    const { block: ledgerBlock, hash } = makeValidBlock({ representative: REP });
    const { block: submittedBlock } = seedPayment(rpc, PRICE_RAW.toString(), {
      alreadyExistsOnProcess: true,
    });
    rpc.setFailProcess("Old block");

    const result = await verifyAndSettleNanoPayment(
      rpc,
      { block: submittedBlock, hash },
      { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
    );

    expect(result.valid).toBe(false);
    expect(result.code).toBe("BLOCK_MISMATCH");
  });

  it("defaults strictTimestamp to true and rejects zero or missing local_timestamp when recency is checked", async () => {
    const rpc = new MockNanoRpcClient();
    const now = 1700001000;
    const { block, hash } = seedPayment(rpc, PRICE_RAW.toString(), {
      local_timestamp: "0",
    });

    const zeroTs = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE_RAW,
        maxBlockAgeSeconds: 600,
        nowSeconds: () => now,
      }
    );
    expect(zeroTs.valid).toBe(false);
    expect(zeroTs.code).toBe("TIMESTAMP_MISSING");

    // Explicit opt-out allows zero timestamp
    const optOut = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE_RAW,
        maxBlockAgeSeconds: 600,
        strictTimestamp: false,
        nowSeconds: () => now,
      }
    );
    expect(optOut.valid).toBe(true);
  });

  it("supports requireConfirmed: false, polling confirmation, and RPC_ERROR during polling", async () => {
    const rpc = new MockNanoRpcClient();
    const { block, hash } = seedPayment(rpc, PRICE_RAW.toString(), {
      confirmed: false,
    });
    const unconfirmedOk = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE_RAW,
        requireConfirmed: false,
      }
    );
    expect(unconfirmedOk.valid).toBe(true);
    expect(unconfirmedOk.confirmed).toBe(false);

    rpc.registerValidBlock(hash, {
      block,
      amount: PRICE_RAW.toString(),
      confirmAfterCalls: 2,
    });
    const polledOk = await verifyAndSettleNanoPayment(
      rpc,
      { block },
      {
        expectedPayTo: MERCHANT,
        expectedRawAmount: PRICE_RAW,
        requireConfirmed: true,
        confirmTimeoutMs: 500,
        confirmPollIntervalMs: 50,
      }
    );
    expect(polledOk.valid).toBe(true);

    rpc.registerValidBlock(hash, {
      block,
      amount: PRICE_RAW.toString(),
      infoError: "Node down",
    });
    const rpcErr = await verifyAndSettleNanoPayment(
      rpc,
      { hash },
      { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
    );
    expect(rpcErr.valid).toBe(false);
    expect(rpcErr.code).toBe("RPC_ERROR");
  });

  it("rejects malformed block fields, wrong subtype, destination mismatch, and insufficient amount", async () => {
    const rpc = new MockNanoRpcClient();
    const { block } = makeValidBlock();

    const badSig = await verifyAndSettleNanoPayment(
      rpc,
      { block: { ...block, signature: "short" } },
      { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
    );
    expect(badSig.valid).toBe(false);
    expect(badSig.code).toBe("INVALID_PROOF");

    // A receive that the node calls a send: the balance went up, whatever the node says.
    const before = makeValidBlock();
    rpc.registerValidBlock(before.hash, { block: before.block, amount: "0" });
    const { block: receive, hash } = makeValidBlock({
      previous: before.hash,
      balance: (BigInt(before.block.balance) + PRICE_RAW).toString(),
      link: nanoAddressToKeyHex(MERCHANT)!,
    });
    rpc.registerValidBlock(hash, {
      block: receive,
      amount: PRICE_RAW.toString(),
      subtype: "send",
    });
    expect(
      (
        await verifyAndSettleNanoPayment(
          rpc,
          { hash },
          { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
        )
      ).code
    ).toBe("WRONG_SUBTYPE");

    // The node's own link_as_account claim does not matter, only the hashed link does.
    const wrongPayee = seedPayment(rpc, PRICE_RAW, {}, OTHER);
    wrongPayee.block.link_as_account = MERCHANT;
    expect(
      (
        await verifyAndSettleNanoPayment(
          rpc,
          { hash: wrongPayee.hash },
          { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
        )
      ).code
    ).toBe("DESTINATION_MISMATCH");

    // The node claims the full amount; the verified blocks prove one raw less.
    const underpaid = seedPayment(rpc, PRICE_RAW - 1n, { amount: PRICE_RAW.toString() });
    expect(
      (
        await verifyAndSettleNanoPayment(
          rpc,
          { hash: underpaid.hash },
          { expectedPayTo: MERCHANT, expectedRawAmount: PRICE_RAW }
        )
      ).code
    ).toBe("INSUFFICIENT_AMOUNT");
  });

  it("rejects stale blocks predating challenge or exceeding maxBlockAgeSeconds", async () => {
    const rpc = new MockNanoRpcClient();
    const now = 1700001000;
    const { block, hash } = seedPayment(rpc, PRICE_RAW.toString(), {
      local_timestamp: (now - 1000).toString(),
    });

    expect(
      (
        await verifyAndSettleNanoPayment(
          rpc,
          { hash },
          {
            expectedPayTo: MERCHANT,
            expectedRawAmount: PRICE_RAW,
            minBlockTimestamp: now - 100,
            clockSkewSeconds: 60,
          }
        )
      ).code
    ).toBe("BLOCK_TOO_OLD");

    expect(
      (
        await verifyAndSettleNanoPayment(
          rpc,
          { hash },
          {
            expectedPayTo: MERCHANT,
            expectedRawAmount: PRICE_RAW,
            maxBlockAgeSeconds: 600,
            nowSeconds: () => now,
          }
        )
      ).code
    ).toBe("BLOCK_TOO_OLD");

    // Future local_timestamp rejected with TIMESTAMP_INVALID
    rpc.registerValidBlock(hash, {
      block,
      amount: PRICE_RAW.toString(),
      local_timestamp: (now + 3600).toString(),
    });
    expect(
      (
        await verifyAndSettleNanoPayment(
          rpc,
          { hash },
          {
            expectedPayTo: MERCHANT,
            expectedRawAmount: PRICE_RAW,
            maxBlockAgeSeconds: 600,
            nowSeconds: () => now,
          }
        )
      ).code
    ).toBe("TIMESTAMP_INVALID");

    // resolveCandidateBlockHash prefers computed hash over fake proof.hash
    expect(
      resolveCandidateBlockHash({ block, hash: "0".repeat(64) })
    ).toBe(hash);
  });
});
