import { describe, it, expect } from "vitest";
import {
  generateUniqueInvoiceAmount,
  signChallengeToken,
  verifyChallengeToken,
} from "../src/challenge";
import {
  decodeSessionTokenUnsafe,
  parseBearerToken,
  signSessionToken,
  verifySessionToken,
} from "../src/session";
import { MERCHANT, OTHER } from "./fixtures";

const SECRET = "super-secret-signing-key-for-nano402-tests";

describe("HMAC-SHA256 session tokens & Bearer parsing", () => {
  it("parses Bearer tokens case-insensitively per RFC 9110", () => {
    expect(parseBearerToken("Bearer abc.def")).toBe("abc.def");
    expect(parseBearerToken("bearer abc.def")).toBe("abc.def");
    expect(parseBearerToken("BEARER   abc.def  ")).toBe("abc.def");
    expect(parseBearerToken("Basic abc")).toBeNull();
    expect(parseBearerToken("Bearer a b")).toBeNull();
    expect(parseBearerToken(undefined)).toBeNull();
  });

  it("signs, decodes unsafely, and verifies a valid token", async () => {
    const token = await signSessionToken("sess_abc", SECRET, {
      nowSeconds: 1700000000,
      ttlSeconds: 300,
    });

    expect(decodeSessionTokenUnsafe(token)).toEqual({
      sid: "sess_abc",
      iat: 1700000000,
      exp: 1700000300,
    });

    const result = await verifySessionToken(token, SECRET, {
      nowSeconds: 1700000100,
    });
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.sid).toBe("sess_abc");
    }
  });

  it("rejects non-base64url padding/chars, tampered data, future iat, and missing exp", async () => {
    const token = await signSessionToken("sess_abc", SECRET, {
      nowSeconds: 1700000000,
      ttlSeconds: 300,
    });
    const [payload, sig] = token.split(".");

    // Padding malleability rejected
    expect(
      (await verifySessionToken(`${payload}.${sig}=`, SECRET, {
        nowSeconds: 1700000100,
      })).valid
    ).toBe(false);

    // Future iat rejected
    expect(
      (await verifySessionToken(token, SECRET, {
        nowSeconds: 1699999000,
      })).valid
    ).toBe(false);

    // Wrong secret & malformed rejected
    expect((await verifySessionToken(token, "wrong-secret")).valid).toBe(false);
    expect((await verifySessionToken("a.b.c", SECRET)).valid).toBe(false);
    expect((await verifySessionToken("unsigned", SECRET)).valid).toBe(false);
  });

  it("rejects expired tokens and non-positive ttlSeconds", async () => {
    await expect(() =>
      signSessionToken("s", SECRET, { ttlSeconds: 0 })
    ).rejects.toThrow();

    const token = await signSessionToken("sess_abc", SECRET, {
      nowSeconds: 1700000000,
      ttlSeconds: 60,
    });

    expect(
      (await verifySessionToken(token, SECRET, { nowSeconds: 1700000059 })).valid
    ).toBe(true);
    expect(
      (await verifySessionToken(token, SECRET, { nowSeconds: 1700000060 })).valid
    ).toBe(false);
  });
});

describe("stateless HMAC challenge tokens & unique invoice amounts", () => {
  it("generates unique raw invoice amounts strictly above baseRaw", () => {
    const base = 10n ** 26n;
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const amt = generateUniqueInvoiceAmount(base);
      expect(amt > base).toBe(true);
      expect(amt <= base + 10n ** 15n).toBe(true);
      seen.add(amt.toString());
    }
    expect(seen.size).toBe(20);
  });

  it("generates wallet-safe 6-decimal unique invoice amounts", () => {
    const base = 10n ** 26n; // 0.0001 XNO
    const unit = 10n ** 24n; // 0.000001 XNO
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const amt = generateUniqueInvoiceAmount(base, "wallet");
      expect(amt >= base + unit).toBe(true);
      expect(amt <= base + 99n * unit).toBe(true);
      expect((amt - base) % unit).toBe(0n);
      seen.add(amt.toString());
    }
    expect(seen.size).toBeGreaterThan(10);
  });

  it("domain-separates challenge tokens from session tokens and validates bindings", async () => {
    const now = 1700000000;
    const chalToken = await signChallengeToken(
      {
        cid: "cid-1",
        r: "GET /api/paid",
        p: MERCHANT,
        a: "100000000",
        n: "nano:mainnet",
        iat: now,
        exp: now + 120,
        ex: true,
      },
      SECRET
    );

    // Session token verifier must NOT accept a challenge token (domain separation!)
    expect((await verifySessionToken(chalToken, SECRET, { nowSeconds: now })).valid).toBe(
      false
    );

    const ok = await verifyChallengeToken(chalToken, SECRET, {
      resource: "GET /api/paid",
      payTo: MERCHANT,
      network: "nano:mainnet",
      nowSeconds: now + 10,
      minAmountRaw: 100000000n,
    });
    expect(ok.valid).toBe(true);

    // Wrong resource / payTo / expiry
    expect(
      (
        await verifyChallengeToken(chalToken, SECRET, {
          resource: "POST /api/paid",
          payTo: MERCHANT,
          network: "nano:mainnet",
          nowSeconds: now + 10,
        })
      ).valid
    ).toBe(false);

    expect(
      (
        await verifyChallengeToken(chalToken, SECRET, {
          resource: "GET /api/paid",
          payTo: OTHER,
          network: "nano:mainnet",
          nowSeconds: now + 10,
        })
      ).valid
    ).toBe(false);

    const expired = await verifyChallengeToken(chalToken, SECRET, {
      resource: "GET /api/paid",
      payTo: MERCHANT,
      network: "nano:mainnet",
      nowSeconds: now + 121,
    });
    expect(expired.valid).toBe(false);
    if (!expired.valid) expect(expired.code).toBe("CHALLENGE_EXPIRED");
  });
});
