import {
  generateUniqueInvoiceAmount,
  signChallengeToken,
  verifyChallengeToken,
} from "../challenge";
import { InMemoryLedgerClient, type LedgerClient } from "../ledger-do";
import { HttpNanoRpcClient, type NanoRpcClient } from "../rpc";
import { parseBearerToken, verifySessionToken } from "../session";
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
} from "../x402";

export interface ExpressLikeRequest {
  headers: Record<string, string | string[] | undefined>;
  method?: string;
  baseUrl?: string;
  originalUrl?: string;
  url?: string;
  path?: string;
  protocol?: string;
  get?: (name: string) => string | undefined;
}

export interface ExpressLikeResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): ExpressLikeResponse;
  json(body: unknown): unknown;
}

export type ExpressNextFunction = (err?: unknown) => void;

export interface ExpressNano402Options {
  payTo: string;
  priceXno: string;
  rpcUrl?: string;
  rpcClient?: NanoRpcClient;
  ledger?: LedgerClient;
  network?: NanoNetwork;
  wsUrl?: string;
  maxTimeoutSeconds?: number;
  description?: string;
  mimeType?: string;
  requireConfirmed?: boolean;
  requireChallenge?: boolean;
  uniqueInvoiceAmount?: boolean;
  strictTimestamp?: boolean;
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
  maxBlockAgeSeconds?: number;
  sessionSecret?: string;
  challengeSecret?: string;
  nowSeconds?: () => number;
}

function getHeader(
  headers: ExpressLikeRequest["headers"],
  name: string
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

export function expressNano402(opts: ExpressNano402Options) {
  const requiredRaw = xnoToRaw(opts.priceXno);
  if (requiredRaw <= 0n) {
    throw new Error(`Invalid priceXno "${opts.priceXno}": must be greater than zero`);
  }

  const network: NanoNetwork = opts.network ?? "nano:mainnet";
  const maxTimeoutSeconds = opts.maxTimeoutSeconds ?? 120;
  const requireConfirmed = opts.requireConfirmed ?? true;
  const requireChallenge = opts.requireChallenge ?? true;
  const uniqueInvoiceAmount = opts.uniqueInvoiceAmount ?? true;
  const strictTimestamp = opts.strictTimestamp ?? true;
  const confirmTimeoutMs = opts.confirmTimeoutMs ?? 3000;
  const confirmPollIntervalMs = opts.confirmPollIntervalMs ?? 250;
  const maxBlockAgeSeconds = opts.maxBlockAgeSeconds ?? 600;
  const mimeType = opts.mimeType ?? "application/json";
  const ledger = opts.ledger ?? new InMemoryLedgerClient();
  const rpc =
    opts.rpcClient ??
    (opts.rpcUrl ? new HttpNanoRpcClient(opts.rpcUrl) : null);
  const challengeSecret = opts.challengeSecret ?? opts.sessionSecret;

  return async (
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next: ExpressNextFunction
  ) => {
    try {
      if (!isValidNanoAddress(opts.payTo)) {
        return res.status(500).json({
          error: "Server misconfigured: invalid payTo Nano address",
        });
      }

      const normalizedPayTo = normalizeNanoAddress(opts.payTo);
      const method = (req.method ?? "GET").toUpperCase();
      const basePath = req.baseUrl ?? "";
      const routePath = req.path ?? req.originalUrl?.split("?")[0] ?? req.url?.split("?")[0] ?? "/";
      const resourcePath = `${basePath}${routePath}`;
      const resourceKey = `${method} ${resourcePath}`;
      const host = req.get?.("host") ?? getHeader(req.headers, "host");
      const resourceUrl = host
        ? `${req.protocol ?? "http"}://${host}${req.originalUrl ?? resourcePath}`
        : (req.originalUrl ?? resourcePath);

      const getNow = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
      const requestReceivedAt = getNow();

      // 1. Optional HMAC-SHA256 signed Bearer session metering
      const bearerToken = parseBearerToken(getHeader(req.headers, "authorization"));
      if (bearerToken && opts.sessionSecret) {
        const verified = await verifySessionToken(bearerToken, opts.sessionSecret, {
          nowSeconds: requestReceivedAt,
        });
        if (verified.valid) {
          const debitRes = await ledger.debit(
            verified.payload.sid,
            requiredRaw.toString()
          );
          if (debitRes.ok) {
            res.setHeader("X-Nano402-Balance-Raw", debitRes.balanceRaw);
            return next();
          }
        }
      }

      // 2. x402 v2 PAYMENT-SIGNATURE verification & settlement
      const sigHeader = getHeader(req.headers, "payment-signature");
      if (sigHeader) {
        const decoded = decodePaymentSignature(sigHeader);
        if (!decoded.ok) {
          return res.status(402).json({
            error: decoded.error,
            code: "INVALID_PAYMENT_HEADER",
          });
        }

        const payment = decoded.value;
        const accepted = payment.accepted;

        if (accepted.scheme !== "exact") {
          return res.status(402).json({
            error: "Unsupported payment scheme (expected exact)",
            code: "INVALID_REQUIREMENTS",
          });
        }

        if (accepted.network !== network) {
          return res.status(402).json({
            error: `Network mismatch: expected ${network}, got ${accepted.network}`,
            code: "NETWORK_MISMATCH",
          });
        }

        if (accepted.asset !== "XNO") {
          return res.status(402).json({
            error: "Unsupported payment asset (expected XNO)",
            code: "INVALID_REQUIREMENTS",
          });
        }

        if (
          !isValidNanoAddress(accepted.payTo) ||
          normalizeNanoAddress(accepted.payTo) !== normalizedPayTo
        ) {
          return res.status(402).json({
            error: "Payment destination does not match merchant address",
            code: "DESTINATION_MISMATCH",
          });
        }

        if (BigInt(accepted.amount) < requiredRaw) {
          return res.status(402).json({
            error: "Accepted amount is below required price",
            code: "INSUFFICIENT_AMOUNT",
          });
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
          return res.status(402).json({
            error: "Challenge ID mismatch between payload and accepted requirements",
            code: "CHALLENGE_MISMATCH",
          });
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
            return res.status(402).json({
              error: "Payment challengeId is required",
              code: "CHALLENGE_REQUIRED",
            });
          }

          if (challengeSecret && challengeTokenOrId.includes(".")) {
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
              return res.status(verifiedChal.status).json({
                error: verifiedChal.error,
                code: verifiedChal.code,
              });
            }
            if (BigInt(accepted.amount) !== BigInt(verifiedChal.payload.a)) {
              return res.status(402).json({
                error: "Accepted amount does not match signed challenge",
                code: "CHALLENGE_MISMATCH",
              });
            }
            redeemChallengeId = verifiedChal.payload.cid;
            expectedRawAmount = BigInt(verifiedChal.payload.a);
            exactAmount = verifiedChal.payload.ex;
            minBlockTimestamp = verifiedChal.payload.iat;
            challengeExpiresAt = verifiedChal.payload.exp;
            statelessChallenge = true;
          } else {
            const preCheck = await ledger.verifyChallenge({
              challengeId: challengeTokenOrId,
              resource: resourceKey,
              payTo: normalizedPayTo,
              network,
              nowSeconds: requestReceivedAt,
            });

            if (!preCheck.valid || !preCheck.challenge) {
              return res.status(preCheck.status).json({
                error: preCheck.error ?? "Invalid payment challenge",
                code: preCheck.code,
              });
            }

            if (BigInt(accepted.amount) !== BigInt(preCheck.challenge.amountRaw)) {
              return res.status(402).json({
                error: "Accepted amount does not match issued challenge",
                code: "CHALLENGE_MISMATCH",
              });
            }

            redeemChallengeId = preCheck.challenge.challengeId;
            expectedRawAmount = BigInt(preCheck.challenge.amountRaw);
            exactAmount = preCheck.challenge.exactAmount === true;
            minBlockTimestamp = preCheck.challenge.issuedAt;
            challengeExpiresAt = preCheck.challenge.expiresAt;
          }
        }

        // Pre-check block replay before calling Nano RPC.
        const candidateHash = resolveCandidateBlockHash(payment.payload);
        if (candidateHash && (await ledger.isBlockClaimed(candidateHash))) {
          return res.status(409).json({
            error: "Block already redeemed",
            code: "BLOCK_REPLAY",
          });
        }

        if (!rpc) {
          return res.status(500).json({
            error: "Server misconfigured: provide rpcUrl or rpcClient",
          });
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
            res.setHeader("Retry-After", "5");
            return res.status(503).json({
              error: verification.error ?? "Nano RPC unavailable",
              code: verification.code,
            });
          }
          return res.status(402).json({
            error: verification.error ?? "Payment verification failed",
            code: verification.code,
          });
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
          nowSeconds: requestReceivedAt,
        });

        if (!redeemRes.redeemed) {
          return res.status(redeemRes.status).json({
            error: redeemRes.error ?? "Payment redemption failed",
            code: redeemRes.code,
          });
        }

        res.setHeader(
          "PAYMENT-RESPONSE",
          encodePaymentResponse({
            success: true,
            transaction: verification.hash,
            network,
            payer: verification.payer,
          })
        );
        return next();
      }

      // 3. Issue a fresh x402 v2 payment challenge
      const invoiceAmount = uniqueInvoiceAmount
        ? generateUniqueInvoiceAmount(requiredRaw)
        : requiredRaw;
      const expiresAt = requestReceivedAt + maxTimeoutSeconds;

      let challengeId: string;
      if (challengeSecret) {
        challengeId = await signChallengeToken(
          {
            cid: crypto.randomUUID(),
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

      const paymentRequired = buildPaymentRequired({
        resource: {
          url: resourceUrl,
          description: opts.description,
          mimeType,
        },
        payTo: normalizedPayTo,
        amountRaw: invoiceAmount,
        network,
        maxTimeoutSeconds,
        challengeId,
        expiresAt,
        wsUrl: opts.wsUrl,
        exactAmount: uniqueInvoiceAmount,
        error: "PAYMENT_REQUIRED",
        message: `Payment of ${opts.priceXno} XNO required to access ${resourcePath}`,
      });

      res.setHeader("PAYMENT-REQUIRED", encodePaymentRequired(paymentRequired));
      return res.status(402).json(paymentRequired);
    } catch (err) {
      return next(err);
    }
  };
}
