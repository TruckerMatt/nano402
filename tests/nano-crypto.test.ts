import { describe, it, expect } from "vitest";
import {
  blake2b,
  bytesToHex,
  computeStateBlockHash,
  nanoAddressToPublicKey,
  publicKeyToNanoAddress,
} from "../src/blake2b";
import { isValidNanoAddress } from "../src/x402";
import { GENESIS_BURN, MERCHANT, MERCHANT_XRB, PAYER, REP } from "./fixtures";

describe("RFC 7693 BLAKE2b & Nano address checksums", () => {
  it("matches official BLAKE2b-512 empty-input prefix and BLAKE2b-256 vector", () => {
    // Official RFC 7693 vector for BLAKE2b-512("")
    const empty512 = bytesToHex(blake2b(new Uint8Array(0), 64), false);
    expect(empty512.startsWith("786a02f742015903c6c6fd852552d272")).toBe(true);

    // Official BLAKE2b-256("abc")
    const abc256 = bytesToHex(
      blake2b(new TextEncoder().encode("abc"), 32),
      false
    );
    expect(abc256).toBe(
      "bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319"
    );

    // Multi-block (> 128 bytes) BLAKE2b-256 consistency (160x 'a')
    const longBuf = new Uint8Array(160).fill(0x61);
    const longHash = blake2b(longBuf, 32);
    expect(longHash.length).toBe(32);
    expect(bytesToHex(longHash, false)).not.toBe(
      bytesToHex(blake2b(longBuf.subarray(0, 128), 32), false)
    );
  });

  it("rejects invalid blake2b output lengths", () => {
    expect(() => blake2b(new Uint8Array(0), 0)).toThrow();
    expect(() => blake2b(new Uint8Array(0), 65)).toThrow();
  });

  it("validates official Nano Genesis burn account and merchant address checksums", () => {
    expect(isValidNanoAddress(GENESIS_BURN)).toBe(true);
    expect(bytesToHex(nanoAddressToPublicKey(GENESIS_BURN)!, false)).toBe(
      "00".repeat(32)
    );
    expect(isValidNanoAddress(MERCHANT)).toBe(true);
    expect(isValidNanoAddress(MERCHANT_XRB)).toBe(true);

    // Flipping the last character breaks the Blake2b-40 checksum
    const badChecksum = `${MERCHANT.slice(0, -1)}${MERCHANT.endsWith("d") ? "c" : "d"}`;
    expect(isValidNanoAddress(badChecksum)).toBe(false);
    expect(nanoAddressToPublicKey(badChecksum)).toBeNull();

    // Syntactically valid regex but wrong checksum must be rejected
    expect(isValidNanoAddress(`nano_3${"1".repeat(59)}`)).toBe(false);
  });

  it("round-trips publicKeyToNanoAddress and nanoAddressToPublicKey", () => {
    const pub = "ab".repeat(32);
    const addr = publicKeyToNanoAddress(pub);
    expect(addr.startsWith("nano_")).toBe(true);
    expect(isValidNanoAddress(addr)).toBe(true);
    expect(bytesToHex(nanoAddressToPublicKey(addr)!, false)).toBe(pub);
  });

  it("computes deterministic 64-char hex Nano state block hashes", () => {
    const h1 = computeStateBlockHash({
      account: PAYER,
      previous: "0".repeat(64),
      representative: REP,
      balance: "1000",
      link: "1".repeat(64),
    });
    const h2 = computeStateBlockHash({
      account: PAYER,
      previous: "0".repeat(64),
      representative: REP,
      balance: "1001",
      link: "1".repeat(64),
    });
    expect(h1).toMatch(/^[0-9A-F]{64}$/);
    expect(h2).toMatch(/^[0-9A-F]{64}$/);
    expect(h1).not.toBe(h2);

    // Accepts nano_ address as link too
    const h3 = computeStateBlockHash({
      account: PAYER,
      previous: "0".repeat(64),
      representative: REP,
      balance: "1000",
      link: MERCHANT,
    });
    expect(h3).toMatch(/^[0-9A-F]{64}$/);

    // Invalid address returns null
    expect(
      computeStateBlockHash({
        account: "nano_invalid",
        previous: "0".repeat(64),
        representative: REP,
        balance: "1000",
        link: "1".repeat(64),
      })
    ).toBeNull();
  });
});
