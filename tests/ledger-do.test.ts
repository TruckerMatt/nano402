import { describe, it, expect } from "vitest";
import {
  InMemoryLedgerClient,
  Nano402Ledger,
  addWallMessage,
  createDurableObjectLedgerClient,
  listWallMessages,
} from "../src/ledger-do";
import { MERCHANT, PAYER, createFakeDurableObjectState } from "./fixtures";

const HASH_A = "A".repeat(64);
const HASH_B = "B".repeat(64);

function createNamespaceForLedger(ledger: Nano402Ledger): DurableObjectNamespace {
  return {
    idFromName: (name: string) => ({ name } as unknown as DurableObjectId),
    get: () =>
      ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          ledger.fetch(new Request(input, init)),
      }) as unknown as DurableObjectStub,
  } as unknown as DurableObjectNamespace;
}

describe("Nano402Ledger Durable Object & client wrapper", () => {
  it("issues, prevents overwrite, verifies, and atomically redeems challenges", async () => {
    const { state } = createFakeDurableObjectState();
    const ledger = new Nano402Ledger(state);
    const client = createDurableObjectLedgerClient(createNamespaceForLedger(ledger));
    const now = 1700000000;

    const issued = await client.issueChallenge({
      challengeId: "fixed-id",
      resource: "GET /api/paid",
      payTo: MERCHANT,
      amountRaw: "1000",
      network: "nano:mainnet",
      ttlSeconds: 120,
      nowSeconds: now,
    });
    expect(issued.challengeId).toBe("fixed-id");

    // Cannot overwrite existing challenge ID
    await expect(
      client.issueChallenge({
        challengeId: "fixed-id",
        resource: "GET /api/paid",
        payTo: MERCHANT,
        amountRaw: "1000",
        network: "nano:mainnet",
        nowSeconds: now,
      })
    ).rejects.toThrow(/already exists/i);

    expect(await client.isBlockClaimed(HASH_A)).toBe(false);

    const verified = await client.verifyChallenge({
      challengeId: "fixed-id",
      resource: "GET /api/paid",
      payTo: MERCHANT,
      amountRaw: "1000",
      network: "nano:mainnet",
      nowSeconds: now + 10,
    });
    expect(verified.valid).toBe(true);

    // Concurrent redemptions of the same block: exactly one succeeds
    const [r1, r2] = await Promise.all([
      client.redeem({
        hash: HASH_A,
        challengeId: "fixed-id",
        requireChallenge: true,
        resource: "GET /api/paid",
        payTo: MERCHANT,
        amountRaw: "1000",
        network: "nano:mainnet",
        payer: PAYER,
        nowSeconds: now + 10,
      }),
      client.redeem({
        hash: HASH_A,
        challengeId: "fixed-id",
        requireChallenge: true,
        resource: "GET /api/paid",
        payTo: MERCHANT,
        amountRaw: "1000",
        network: "nano:mainnet",
        payer: PAYER,
        nowSeconds: now + 10,
      }),
    ]);

    const successes = [r1, r2].filter((r) => r.redeemed);
    const conflicts = [r1, r2].filter((r) => r.status === 409);
    expect(successes).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(await client.isBlockClaimed(HASH_A)).toBe(true);

    // Replaying same challenge with another block fails 409
    const chalReplay = await client.redeem({
      hash: HASH_B,
      challengeId: "fixed-id",
      requireChallenge: true,
      resource: "GET /api/paid",
      payTo: MERCHANT,
      amountRaw: "1000",
      network: "nano:mainnet",
      nowSeconds: now + 15,
    });
    expect(chalReplay.status).toBe(409);
    expect(chalReplay.code).toBe("CHALLENGE_REDEEMED");
  });

  it("handles stateless challenge markers and atomic concurrent creditFromBlock / debit", async () => {
    const { state } = createFakeDurableObjectState();
    const ledger = new Nano402Ledger(state);
    const client = createDurableObjectLedgerClient(createNamespaceForLedger(ledger));
    const now = 1700000000;

    // Concurrent creditFromBlock for same block -> only 1 succeeds
    const [c1, c2] = await Promise.all([
      client.creditFromBlock({
        hash: HASH_A,
        sessionId: "s1",
        amountRaw: "500",
        intentId: "intent-1",
        intentExpiresAt: now + 120,
        nowSeconds: now,
      }),
      client.creditFromBlock({
        hash: HASH_A,
        sessionId: "s2",
        amountRaw: "500",
        intentId: "intent-2",
        intentExpiresAt: now + 120,
        nowSeconds: now,
      }),
    ]);
    expect([c1, c2].filter((r) => r.credited)).toHaveLength(1);
    expect([c1, c2].filter((r) => r.status === 409)).toHaveLength(1);

    // Reusing intent-1 with a different block fails if intent-1 won, or test explicitly:
    const intentOnce = await client.creditFromBlock({
      hash: "C".repeat(64),
      sessionId: "s3",
      amountRaw: "300",
      intentId: "intent-fixed",
      nowSeconds: now,
    });
    expect(intentOnce.credited).toBe(true);
    const intentTwice = await client.creditFromBlock({
      hash: "D".repeat(64),
      sessionId: "s3",
      amountRaw: "300",
      intentId: "intent-fixed",
      nowSeconds: now,
    });
    expect(intentTwice.status).toBe(409);
    expect(intentTwice.code).toBe("INTENT_REDEEMED");

    // Concurrent debits cannot overdraw balance
    await client.credit("race", "100");
    const debits = await Promise.all([
      client.debit("race", "60"),
      client.debit("race", "60"),
    ]);
    expect(debits.filter((d) => d.ok)).toHaveLength(1);
    expect(debits.filter((d) => !d.ok)).toHaveLength(1);
    expect((await client.balance("race")).balanceRaw).toBe("40");

    // Stateless challenge marker single-use
    const sr1 = await client.redeem({
      hash: "E".repeat(64),
      challengeId: "stateless-1",
      requireChallenge: true,
      statelessChallenge: true,
      challengeExpiresAt: now + 120,
      nowSeconds: now,
    });
    expect(sr1.redeemed).toBe(true);

    const sr2 = await client.redeem({
      hash: "F".repeat(64),
      challengeId: "stateless-1",
      requireChallenge: true,
      statelessChallenge: true,
      challengeExpiresAt: now + 120,
      nowSeconds: now,
    });
    expect(sr2.status).toBe(409);
    expect(sr2.code).toBe("CHALLENGE_REDEEMED");
  });

  it("prunes expired records via DO alarm() and InMemoryLedgerClient.pruneExpired()", async () => {
    const { state, store, getAlarmAt } = createFakeDurableObjectState();
    const ledger = new Nano402Ledger(state);
    const client = createDurableObjectLedgerClient(createNamespaceForLedger(ledger));
    // Redeemed blocks are kept for at least 7 days, see upgrade.test.ts.
    const past = Math.floor(Date.now() / 1000) - 8 * 86_400;

    await client.issueChallenge({
      challengeId: "old-chal",
      resource: "GET /api/paid",
      payTo: MERCHANT,
      amountRaw: "100",
      network: "nano:mainnet",
      ttlSeconds: 10,
      nowSeconds: past,
    });
    await client.redeem({
      hash: HASH_A,
      statelessChallenge: true,
      challengeId: "old-marker",
      challengeExpiresAt: past + 10,
      blockTtlSeconds: 10,
      nowSeconds: past,
    });
    expect(getAlarmAt()).not.toBeNull();
    expect(store.has("challenge:old-chal")).toBe(true);
    expect(store.has("used_chal:old-marker")).toBe(true);
    expect(store.has(`block:${HASH_A}`)).toBe(true);

    await ledger.alarm();

    expect(store.has("challenge:old-chal")).toBe(false);
    expect(store.has("used_chal:old-marker")).toBe(false);
    expect(store.has(`block:${HASH_A}`)).toBe(false);

    // InMemoryLedgerClient pruneExpired
    const mem = new InMemoryLedgerClient();
    await mem.issueChallenge({
      challengeId: "mem-old",
      resource: "GET /api/paid",
      payTo: MERCHANT,
      amountRaw: "100",
      network: "nano:mainnet",
      ttlSeconds: 10,
      nowSeconds: 100,
    });
    expect(mem.pruneExpired(200)).toBe(1);
  });

  it("chunks DO alarm() deletes into <=128-key batches and never prunes null-TTL blocks", async () => {
    const { state, store } = createFakeDurableObjectState();
    const deleteBatchSizes: number[] = [];
    const origDelete = state.storage.delete.bind(state.storage);
    (state.storage as { delete: (keys: string | string[]) => Promise<boolean | number> }).delete = async (
      keys: string | string[]
    ) => {
      if (Array.isArray(keys)) {
        deleteBatchSizes.push(keys.length);
        if (keys.length > 128) {
          throw new RangeError("Exceeded 128-key DO delete limit");
        }
        return origDelete(keys);
      }
      return origDelete(keys);
    };

    const ledger = new Nano402Ledger(state);
    const client = createDurableObjectLedgerClient(createNamespaceForLedger(ledger));
    const past = Math.floor(Date.now() / 1000) - 1000;

    // Seed 200 expired challenges (>128)
    for (let i = 0; i < 200; i++) {
      await client.issueChallenge({
        challengeId: `exp-${i}`,
        resource: "GET /api/paid",
        payTo: MERCHANT,
        amountRaw: "100",
        network: "nano:mainnet",
        ttlSeconds: 10,
        nowSeconds: past,
      });
    }

    // Seed a permanent block (blockTtlSeconds: null, used when strictTimestamp: false)
    await client.redeem({
      hash: HASH_B,
      blockTtlSeconds: null,
      nowSeconds: past,
    });

    await ledger.alarm();

    expect(deleteBatchSizes).toEqual([128, 72]);
    expect(store.has(`block:${HASH_B}`)).toBe(true);
    expect(store.has("challenge:exp-0")).toBe(false);
    expect(store.has("challenge:exp-199")).toBe(false);
  });

  it("handles non-JSON DO platform errors in createDurableObjectLedgerClient and 400/405 in DO", async () => {
    const brokenNs = {
      idFromName: () => ({} as DurableObjectId),
      get: () =>
        ({
          fetch: async () => new Response("Internal Error", { status: 500 }),
        }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;

    const brokenClient = createDurableObjectLedgerClient(brokenNs);
    await expect(brokenClient.balance("s1")).rejects.toThrow(/invalid JSON/i);

    const { state } = createFakeDurableObjectState();
    const ledger = new Nano402Ledger(state);
    expect(
      (await ledger.fetch(new Request("https://ledger/balance", { method: "GET" })))
        .status
    ).toBe(405);
    expect(
      (
        await ledger.fetch(
          new Request("https://ledger/claim-block", {
            method: "POST",
            body: JSON.stringify({ hash: "bad" }),
          })
        )
      ).status
    ).toBe(400);
  });

  it("persists, sanitizes, validates, and caps wall messages at 25", async () => {
    const { state } = createFakeDurableObjectState();
    const ledger = new Nano402Ledger(state);
    const ns = createNamespaceForLedger(ledger);

    expect(await listWallMessages(ns)).toEqual([]);

    // Rejects empty/whitespace and >140 chars
    await expect(addWallMessage(ns, { text: "   \n\t  " })).rejects.toThrow(/between 1 and 140/i);
    await expect(addWallMessage(ns, { text: "x".repeat(141) })).rejects.toThrow(/between 1 and 140/i);

    // Rejects invalid transaction hash
    await expect(
      addWallMessage(ns, { text: "hello", transaction: "not-a-hash" })
    ).rejects.toThrow(/64 hex/i);

    // Strips control chars and defaults author to truncated payer
    const added = await addWallMessage(ns, {
      text: "Hello\x00\nworld!\tfrom nano",
      author: "  Alice\n  ",
      payer: PAYER,
      transaction: HASH_A.toLowerCase(),
      paidVia: "x402",
      amountXno: "0.0001",
    });
    expect(added.message.text).toBe("Hello world! from nano");
    expect(added.message.author).toBe("Alice");
    expect(added.message.transaction).toBe(HASH_A);

    const anon = await addWallMessage(ns, {
      text: "Second post",
      payer: PAYER,
      paidVia: "session",
    });
    expect(anon.message.author).toContain("...");

    // Cap at 25 newest messages
    for (let i = 0; i < 30; i++) {
      await addWallMessage(ns, { text: `msg-${i}` });
    }
    const all = await listWallMessages(ns);
    expect(all).toHaveLength(25);
    expect(all[0].text).toBe("msg-29");
    expect(all[24].text).toBe("msg-5");
  });
});
