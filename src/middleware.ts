import type { MiddlewareHandler } from "hono";
import {
  generateUniqueInvoiceAmount,
  signChallengeToken,
  verifyChallengeToken,
  type UniqueInvoiceMode,
} from "./challenge";
import {
  createDurableObjectLedgerClient,
  type LedgerClient,
} from "./ledger-do";
import { getDefaultMockRpc, HttpNanoRpcClient, type NanoRpcClient } from "./rpc";
import { parseBearerToken, verifySessionToken } from "./session";
import {
  buildPaymentRequired,
  decodePaymentSignature,
  encodePaymentRequired,
  encodePaymentResponse,
  isValidNanoAddress,
  normalizeNanoAddress,
  resolveCandidateBlockHash,
  verifyAndSettleNanoPayment,
  xnoToRaw,
  type NanoNetwork,
} from "./x402";

export interface Nano402Env {
  NANO_RPC_URL?: string;
  NANO_RPC_MODE?: string;
  NANO_WS_URL?: string;
  NANO_NETWORK?: NanoNetwork;
  MERCHANT_NANO_ADDRESS?: string;
  SESSION_SECRET?: string;
  CHALLENGE_SECRET?: string;
  NANO402_LEDGER?: DurableObjectNamespace;
}

export interface Nano402PaymentContext {
  method: "x402" | "session";
  transaction?: string;
  payer?: string;
  amountRaw?: string;
  network?: NanoNetwork;
  sessionId?: string;
  balanceRaw?: string;
}

export interface Nano402Config {
  priceXno: string;
  maxTimeoutSeconds?: number;
  description?: string;
  mimeType?: string;
  requireConfirmed?: boolean;
  requireChallenge?: boolean;
  /** Add a negligible unique raw offset to prevent WS front-running & collisions. Defaults to true. */
  uniqueInvoiceAmount?: boolean;
  /** "raw" adds 1..10^15 raw (best for automated/WebNano); "wallet" adds 0.000001..0.000099 XNO (6-decimal safe for Natrium). Defaults to "raw". */
  uniqueInvoiceMode?: UniqueInvoiceMode;
  /** Reject blocks with missing or zero local_timestamp. Defaults to true. */
  strictTimestamp?: boolean;
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
  maxBlockAgeSeconds?: number;
  network?: NanoNetwork;
  payTo?: string;
  wsUrl?: string;
  sessionSecret?: string;
  challengeSecret?: string;
  rpcClient?: NanoRpcClient;
  ledger?: LedgerClient;
  nowSeconds?: () => number;
}

function resolveRpcClient(config: Nano402Config, env: Nano402Env): NanoRpcClient | null {
  if (config.rpcClient) return config.rpcClient;
  if (env.NANO_RPC_MODE === "mock") return getDefaultMockRpc();
  if (env.NANO_RPC_URL) return new HttpNanoRpcClient(env.NANO_RPC_URL);
  return null;
}

function resolveLedgerClient(config: Nano402Config, env: Nano402Env): LedgerClient | null {
  if (config.ledger) return config.ledger;
  if (env.NANO402_LEDGER) return createDurableObjectLedgerClient(env.NANO402_LEDGER);
  return null;
}

export function nano402(config: Nano402Config): MiddlewareHandler {
  const requiredRaw = xnoToRaw(config.priceXno);
  if (requiredRaw <= 0n) {
    throw new Error(`Invalid priceXno "${config.priceXno}": must be greater than zero`);
  }

  const maxTimeoutSeconds = config.maxTimeoutSeconds ?? 120;
  const requireConfirmed = config.requireConfirmed ?? true;
  const requireChallenge = config.requireChallenge ?? true;
  const uniqueInvoiceAmount = config.uniqueInvoiceAmount ?? true;
  const uniqueInvoiceMode = config.uniqueInvoiceMode ?? "raw";
  const strictTimestamp = config.strictTimestamp ?? true;
  const confirmTimeoutMs = config.confirmTimeoutMs ?? 3000;
  const confirmPollIntervalMs = config.confirmPollIntervalMs ?? 250;
  const maxBlockAgeSeconds = config.maxBlockAgeSeconds ?? 600;
  const mimeType = config.mimeType ?? "application/json";

  return async (c, next) => {
    const env = (c.env ?? {}) as Nano402Env;
    const payTo = config.payTo ?? env.MERCHANT_NANO_ADDRESS ?? "";

    if (!isValidNanoAddress(payTo)) {
      return c.json(
        { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
        500
      );
    }

    const normalizedPayTo = normalizeNanoAddress(payTo);
    const network: NanoNetwork = config.network ?? env.NANO_NETWORK ?? "nano:mainnet";
    const ledger = resolveLedgerClient(config, env);

    if (!ledger) {
      return c.json(
        { error: "Server misconfigured: missing NANO402_LEDGER binding" },
        500
      );
    }

    const getNow = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    const requestReceivedAt = getNow();
    const sessionSecret = config.sessionSecret ?? env.SESSION_SECRET;
    const challengeSecret =
      config.challengeSecret ?? env.CHALLENGE_SECRET ?? sessionSecret;
    const resourceKey = `${c.req.method.toUpperCase()} ${c.req.path}`;

    // 1. Optional HMAC-SHA256 signed Bearer session metering (case-insensitive per RFC 9110)
    const bearerToken = parseBearerToken(c.req.header("Authorization"));
    if (bearerToken && sessionSecret) {
      const verified = await verifySessionToken(bearerToken, sessionSecret, {
        nowSeconds: requestReceivedAt,
      });
      if (verified.valid) {
        const debitRes = await ledger.debit(
          verified.payload.sid,
          requiredRaw.toString()
        );
        if (debitRes.ok) {
          c.header("X-Nano402-Balance-Raw", debitRes.balanceRaw);
          (c as unknown as { set: (k: string, v: unknown) => void }).set(
            "nano402Payment",
            {
              method: "session",
              sessionId: verified.payload.sid,
              balanceRaw: debitRes.balanceRaw,
              amountRaw: requiredRaw.toString(),
              network,
            } satisfies Nano402PaymentContext
          );
          return next();
        }
      }
    }

    // 2. x402 v2 PAYMENT-SIGNATURE header verification & settlement
    const sigHeader = c.req.header("PAYMENT-SIGNATURE");
    if (sigHeader) {
      const decoded = decodePaymentSignature(sigHeader);
      if (!decoded.ok) {
        return c.json(
          {
            error: decoded.error,
            code: "INVALID_PAYMENT_HEADER",
          },
          402
        );
      }

      const payment = decoded.value;
      const accepted = payment.accepted;

      if (accepted.scheme !== "exact") {
        return c.json(
          {
            error: "Unsupported payment scheme (expected exact)",
            code: "INVALID_REQUIREMENTS",
          },
          402
        );
      }

      if (accepted.network !== network) {
        return c.json(
          {
            error: `Network mismatch: expected ${network}, got ${accepted.network}`,
            code: "NETWORK_MISMATCH",
          },
          402
        );
      }

      if (accepted.asset !== "XNO") {
        return c.json(
          {
            error: "Unsupported payment asset (expected XNO)",
            code: "INVALID_REQUIREMENTS",
          },
          402
        );
      }

      if (
        !isValidNanoAddress(accepted.payTo) ||
        normalizeNanoAddress(accepted.payTo) !== normalizedPayTo
      ) {
        return c.json(
          {
            error: "Payment destination does not match merchant address",
            code: "DESTINATION_MISMATCH",
          },
          402
        );
      }

      if (BigInt(accepted.amount) < requiredRaw) {
        return c.json(
          {
            error: "Accepted amount is below required price",
            code: "INSUFFICIENT_AMOUNT",
          },
          402
        );
      }

      const payloadChallengeId =
        typeof payment.payload.challengeId === "string" &&
        payment.payload.challengeId.trim().length > 0
          ? payment.payload.challengeId.trim()
          : undefined;
      const extraChallengeId =
        typeof accepted.extra?.challengeId === "string" &&
        accepted.extra.challengeId.trim().length > 0
          ? accepted.extra.challengeId.trim()
          : undefined;

      if (
        payloadChallengeId &&
        extraChallengeId &&
        payloadChallengeId !== extraChallengeId
      ) {
        return c.json(
          {
            error: "Challenge ID mismatch between payload and accepted requirements",
            code: "CHALLENGE_MISMATCH",
          },
          402
        );
      }

      const challengeTokenOrId = payloadChallengeId ?? extraChallengeId;

      let expectedRawAmount = requiredRaw;
      let exactAmount = false;
      let minBlockTimestamp: number | undefined;
      let redeemChallengeId: string | undefined;
      let statelessChallenge = false;
      let challengeExpiresAt: number | undefined;

      if (requireChallenge) {
        if (!challengeTokenOrId) {
          return c.json(
            {
              error: "Payment challengeId is required",
              code: "CHALLENGE_REQUIRED",
            },
            402
          );
        }

        if (challengeSecret && challengeTokenOrId.includes(".")) {
          // Stateless HMAC challenge path (zero DO writes on 402 issuance)
          const verifiedChal = await verifyChallengeToken(
            challengeTokenOrId,
            challengeSecret,
            {
              resource: resourceKey,
              payTo: normalizedPayTo,
              network,
              nowSeconds: requestReceivedAt,
              minAmountRaw: requiredRaw,
            }
          );

          if (!verifiedChal.valid) {
            return c.json(
              {
                error: verifiedChal.error,
                code: verifiedChal.code,
              },
              verifiedChal.status
            );
          }

          if (BigInt(accepted.amount) !== BigInt(verifiedChal.payload.a)) {
            return c.json(
              {
                error: "Accepted amount does not match signed challenge",
                code: "CHALLENGE_MISMATCH",
              },
              402
            );
          }

          redeemChallengeId = verifiedChal.payload.cid;
          expectedRawAmount = BigInt(verifiedChal.payload.a);
          exactAmount = verifiedChal.payload.ex;
          minBlockTimestamp = verifiedChal.payload.iat;
          challengeExpiresAt = verifiedChal.payload.exp;
          statelessChallenge = true;
        } else {
          // Stateful DO challenge fallback (for non-secret configs or legacy challenge IDs)
          const preCheck = await ledger.verifyChallenge({
            challengeId: challengeTokenOrId,
            resource: resourceKey,
            payTo: normalizedPayTo,
            network,
            nowSeconds: requestReceivedAt,
          });

          if (!preCheck.valid || !preCheck.challenge) {
            return c.json(
              {
                error: preCheck.error ?? "Invalid payment challenge",
                code: preCheck.code,
              },
              preCheck.status as 402 | 409
            );
          }

          if (BigInt(accepted.amount) !== BigInt(preCheck.challenge.amountRaw)) {
            return c.json(
              {
                error: "Accepted amount does not match issued challenge",
                code: "CHALLENGE_MISMATCH",
              },
              402
            );
          }

          redeemChallengeId = preCheck.challenge.challengeId;
          expectedRawAmount = BigInt(preCheck.challenge.amountRaw);
          exactAmount = preCheck.challenge.exactAmount === true;
          minBlockTimestamp = preCheck.challenge.issuedAt;
          challengeExpiresAt = preCheck.challenge.expiresAt;
        }
      }

      // Pre-check block replay BEFORE touching Nano RPC (blocks RPC amplification DoS).
      const candidateHash = resolveCandidateBlockHash(payment.payload);
      if (candidateHash && (await ledger.isBlockClaimed(candidateHash))) {
        return c.json(
          {
            error: "Block already redeemed",
            code: "BLOCK_REPLAY",
          },
          409
        );
      }

      const rpc = resolveRpcClient(config, env);
      if (!rpc) {
        return c.json(
          { error: "Server misconfigured: missing NANO_RPC_URL" },
          500
        );
      }

      const verification = await verifyAndSettleNanoPayment(rpc, payment.payload, {
        expectedPayTo: normalizedPayTo,
        expectedRawAmount,
        exactAmount,
        requireConfirmed,
        confirmTimeoutMs,
        confirmPollIntervalMs,
        minBlockTimestamp,
        maxBlockAgeSeconds,
        strictTimestamp,
        nowSeconds: getNow,
      });

      if (!verification.valid || !verification.hash) {
        if (verification.code === "RPC_ERROR") {
          c.header("Retry-After", "5");
          return c.json(
            {
              error: verification.error ?? "Nano RPC unavailable",
              code: verification.code,
            },
            503
          );
        }
        return c.json(
          {
            error: verification.error ?? "Payment verification failed",
            code: verification.code,
          },
          402
        );
      }

      // When strictTimestamp is disabled, never expire block records (prevents hourly replay).
      const blockTtlSeconds = strictTimestamp
        ? Math.max(maxBlockAgeSeconds + 300, 3600)
        : null;
      const redeemRes = await ledger.redeem({
        hash: verification.hash,
        challengeId: redeemChallengeId,
        requireChallenge,
        statelessChallenge,
        challengeExpiresAt,
        blockTtlSeconds,
        resource: resourceKey,
        payTo: normalizedPayTo,
        amountRaw: verification.amountRaw ?? expectedRawAmount.toString(),
        network,
        payer: verification.payer,
        // Evaluate expiry against request receipt time so confirmation polling doesn't burn funds.
        nowSeconds: requestReceivedAt,
      });

      if (!redeemRes.redeemed) {
        return c.json(
          {
            error: redeemRes.error ?? "Payment redemption failed",
            code: redeemRes.code,
          },
          redeemRes.status as 400 | 402 | 409
        );
      }

      const settleResponseHeader = encodePaymentResponse({
        success: true,
        transaction: verification.hash,
        network,
        payer: verification.payer,
      });

      c.header("PAYMENT-RESPONSE", settleResponseHeader);
      (c as unknown as { set: (k: string, v: unknown) => void }).set(
        "nano402Payment",
        {
          method: "x402",
          transaction: verification.hash,
          payer: verification.payer,
          amountRaw: verification.amountRaw ?? expectedRawAmount.toString(),
          network,
        } satisfies Nano402PaymentContext
      );
      return next();
    }

    // 3. Issue a fresh x402 v2 payment challenge
    const invoiceAmount = uniqueInvoiceAmount
      ? generateUniqueInvoiceAmount(requiredRaw, uniqueInvoiceMode)
      : requiredRaw;
    const expiresAt = requestReceivedAt + maxTimeoutSeconds;

    let challengeId: string;
    if (challengeSecret) {
      // Zero DO/memory writes on unauthenticated 402 requests.
      const cid = crypto.randomUUID();
      challengeId = await signChallengeToken(
        {
          cid,
          r: resourceKey,
          p: normalizedPayTo,
          a: invoiceAmount.toString(),
          n: network,
          iat: requestReceivedAt,
          exp: expiresAt,
          ex: uniqueInvoiceAmount,
        },
        challengeSecret
      );
    } else {
      const challenge = await ledger.issueChallenge({
        resource: resourceKey,
        payTo: normalizedPayTo,
        amountRaw: invoiceAmount.toString(),
        network,
        exactAmount: uniqueInvoiceAmount,
        ttlSeconds: maxTimeoutSeconds,
        nowSeconds: requestReceivedAt,
      });
      challengeId = challenge.challengeId;
    }

    const wsUrl = config.wsUrl ?? env.NANO_WS_URL;
    const paymentRequired = buildPaymentRequired({
      resource: {
        url: c.req.url,
        description: config.description,
        mimeType,
      },
      payTo: normalizedPayTo,
      amountRaw: invoiceAmount,
      network,
      maxTimeoutSeconds,
      challengeId,
      expiresAt,
      wsUrl: wsUrl || undefined,
      exactAmount: uniqueInvoiceAmount,
      error: "PAYMENT_REQUIRED",
      message: `Payment of ${config.priceXno} XNO required to access ${c.req.path}`,
    });

    c.header("PAYMENT-REQUIRED", encodePaymentRequired(paymentRequired));
    return c.json(paymentRequired, 402);
  };
}
