import type { MiddlewareHandler } from "hono";
import {
  assertUniqueInvoiceMode,
  generateUniqueInvoiceAmount,
  signChallengeToken,
  type UniqueInvoiceMode,
} from "./challenge";
import {
  createDurableObjectLedgerClient,
  type LedgerClient,
} from "./ledger-do";
import { getDefaultMockRpc, HttpNanoRpcClient, type NanoRpcClient } from "./rpc";
import {
  isPlaceholderSecret,
  parseBearerToken,
  PLACEHOLDER_SECRET_ERROR,
  verifySessionToken,
} from "./session";
import { releaseFailedPayment, settlePaymentHeader } from "./settlement";
import {
  buildPaymentRequired,
  encodePaymentRequired,
  encodePaymentResponse,
  isValidNanoAddress,
  normalizeNanoAddress,
  xnoToRaw,
  type NanoNetwork,
} from "./x402";

export interface Nano402Env {
  NANO_RPC_URL?: string;
  /** Nodes that must agree on a payment. Defaults to 2 when NANO_RPC_URL lists several. */
  NANO_RPC_MIN_AGREEMENT?: string;
  NANO_RPC_MODE?: string;
  NANO_WS_URL?: string;
  NANO_NETWORK?: NanoNetwork;
  MERCHANT_NANO_ADDRESS?: string;
  SESSION_SECRET?: string;
  CHALLENGE_SECRET?: string;
  /** Name of this site, see Nano402Config.audience. */
  NANO402_AUDIENCE?: string;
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
  /**
   * Add a random 1..10^15 raw offset so that nobody else can guess or share the amount.
   * Defaults to true. UNSAFE when false: any payer can claim another payer's payment.
   */
  uniqueInvoiceAmount?: boolean;
  /** Only "raw" exists; the guessable "wallet" mode was removed and now throws. */
  uniqueInvoiceMode?: UniqueInvoiceMode;
  /** Reject blocks with missing or zero local_timestamp. Defaults to true. */
  strictTimestamp?: boolean;
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
  maxBlockAgeSeconds?: number;
  /**
   * How long after the challenge expired a payment made in time may still be handed in.
   * Defaults to 3600. Needs a challenge or session secret.
   */
  lateProofGraceSeconds?: number;
  network?: NanoNetwork;
  payTo?: string;
  wsUrl?: string;
  sessionSecret?: string;
  challengeSecret?: string;
  /**
   * Name of this site. Invoices and top-up intents are valid only for the site that issued them,
   * even when another site uses the same secret and address. Defaults to NANO402_AUDIENCE, then to
   * the host of the request URL. Set it when a server can be reached under several host names, or
   * accepts any Host header (most Node servers; Cloudflare Workers do not).
   */
  audience?: string;
  rpcClient?: NanoRpcClient;
  ledger?: LedgerClient;
  nowSeconds?: () => number;
}

/** The site name that challenge tokens are bound to. */
export function resolveAudience(
  configured: string | undefined,
  env: Pick<Nano402Env, "NANO402_AUDIENCE">,
  requestUrl: string
): string {
  return configured || env.NANO402_AUDIENCE || new URL(requestUrl).host.toLowerCase();
}

/** Builds the RPC client from NANO_RPC_URL (comma-separated) and NANO_RPC_MIN_AGREEMENT. */
export function createRpcClientFromEnv(env: Nano402Env): NanoRpcClient | null {
  if (env.NANO_RPC_MODE === "mock") return getDefaultMockRpc();
  if (!env.NANO_RPC_URL) return null;
  return new HttpNanoRpcClient(env.NANO_RPC_URL, {
    minAgreement: env.NANO_RPC_MIN_AGREEMENT
      ? Number(env.NANO_RPC_MIN_AGREEMENT)
      : undefined,
  });
}

function resolveRpcClient(config: Nano402Config, env: Nano402Env): NanoRpcClient | null {
  return config.rpcClient ?? createRpcClientFromEnv(env);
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
  assertUniqueInvoiceMode(uniqueInvoiceMode);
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
    if (isPlaceholderSecret(sessionSecret) || isPlaceholderSecret(challengeSecret)) {
      return c.json({ error: PLACEHOLDER_SECRET_ERROR }, 500);
    }
    const resourceKey = `${c.req.method.toUpperCase()} ${c.req.path}`;
    const audience = resolveAudience(config.audience, env, c.req.url);

    // A handler that throws or answers 5xx delivered nothing: give the payment back. In Hono an
    // error thrown by a handler ends up in c.error instead of rejecting next().
    const runPaidHandler = async (
      paid: Parameters<typeof releaseFailedPayment>[1]
    ): Promise<void> => {
      try {
        await next();
      } catch (err) {
        await releaseFailedPayment(ledger, paid);
        throw err;
      }
      if (c.error || c.res.status >= 500) await releaseFailedPayment(ledger, paid);
    };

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
          return runPaidHandler({
            method: "session",
            sessionId: verified.payload.sid,
            costRaw: requiredRaw.toString(),
          });
        }
      }
    }

    // 2. x402 v2 PAYMENT-SIGNATURE header verification & settlement
    const sigHeader = c.req.header("PAYMENT-SIGNATURE");
    if (sigHeader) {
      const settled = await settlePaymentHeader(sigHeader, {
        ledger,
        rpc: resolveRpcClient(config, env),
        resource: resourceKey,
        payTo: normalizedPayTo,
        network,
        priceRaw: requiredRaw,
        challengeSecret,
        audience,
        requireChallenge,
        requireConfirmed,
        strictTimestamp,
        confirmTimeoutMs,
        confirmPollIntervalMs,
        maxBlockAgeSeconds,
        lateProofGraceSeconds: config.lateProofGraceSeconds,
        requestReceivedAt,
        nowSeconds: getNow,
      });

      if (!settled.ok) {
        if (settled.retryAfterSeconds !== undefined) {
          c.header("Retry-After", String(settled.retryAfterSeconds));
        }
        return c.json(
          { error: settled.error, ...(settled.code ? { code: settled.code } : {}) },
          settled.status as 400 | 402 | 409 | 500 | 503
        );
      }

      const settleResponseHeader = encodePaymentResponse({
        success: true,
        transaction: settled.hash,
        network,
        payer: settled.payer,
      });

      c.header("PAYMENT-RESPONSE", settleResponseHeader);
      (c as unknown as { set: (k: string, v: unknown) => void }).set(
        "nano402Payment",
        {
          method: "x402",
          transaction: settled.hash,
          payer: settled.payer,
          amountRaw: settled.amountRaw,
          network,
        } satisfies Nano402PaymentContext
      );
      return runPaidHandler({
        method: "x402",
        hash: settled.hash,
        challengeId: settled.challengeId,
      });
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
          aud: audience,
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
