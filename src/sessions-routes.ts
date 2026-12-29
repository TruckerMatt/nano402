import { Hono } from "hono";
import {
  generateUniqueInvoiceAmount,
  signChallengeToken,
  verifyChallengeToken,
  type StatelessChallengePayload,
  type UniqueInvoiceMode,
} from "./challenge";
import {
  createDurableObjectLedgerClient,
  type LedgerClient,
} from "./ledger-do";
import type { Nano402Env } from "./middleware";
import {
  getDefaultMockRpc,
  HttpNanoRpcClient,
  type NanoRpcClient,
  type NanoSignedStateBlock,
} from "./rpc";
import { parseBearerToken, signSessionToken, verifySessionToken } from "./session";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  resolveCandidateBlockHash,
  verifyAndSettleNanoPayment,
  xnoToRaw,
  type NanoNetwork,
} from "./x402";

export interface Nano402SessionRoutesConfig {
  minTopupXno?: string;
  sessionTtlSeconds?: number;
  intentTtlSeconds?: number;
  /** Require a signed top-up intent token with unique raw amount (blocks WS front-running). Defaults to true. */
  requireTopupIntent?: boolean;
  /** Add a unique offset to each top-up intent. Defaults to true. */
  uniqueInvoiceAmount?: boolean;
  /** "raw" adds 1..10^15 raw; "wallet" adds 0.000001..0.000099 XNO (6-decimal safe for Natrium). Defaults to "raw". */
  uniqueInvoiceMode?: UniqueInvoiceMode;
  /** Reject blocks with missing or zero local_timestamp. Defaults to true. */
  strictTimestamp?: boolean;
  requireConfirmed?: boolean;
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
  maxBlockAgeSeconds?: number;
  network?: NanoNetwork;
  payTo?: string;
  wsUrl?: string;
  sessionSecret?: string;
  rpcClient?: NanoRpcClient;
  ledger?: LedgerClient;
  nowSeconds?: () => number;
}

const TOPUP_RESOURCE = "POST session:topup";

function resolveRpc(
  config: Nano402SessionRoutesConfig,
  env: Nano402Env
): NanoRpcClient | null {
  if (config.rpcClient) return config.rpcClient;
  if (env.NANO_RPC_MODE === "mock") return getDefaultMockRpc();
  if (env.NANO_RPC_URL) return new HttpNanoRpcClient(env.NANO_RPC_URL);
  return null;
}

function resolveLedger(
  config: Nano402SessionRoutesConfig,
  env: Nano402Env
): LedgerClient | null {
  if (config.ledger) return config.ledger;
  if (env.NANO402_LEDGER) return createDurableObjectLedgerClient(env.NANO402_LEDGER);
  return null;
}

export function createNano402SessionRoutes(
  config: Nano402SessionRoutesConfig = {}
) {
  const minTopupXno = config.minTopupXno ?? "0.0001";
  const minTopupRaw = xnoToRaw(minTopupXno);
  if (minTopupRaw <= 0n) {
    throw new Error(
      `Invalid minTopupXno "${minTopupXno}": must be greater than zero`
    );
  }

  const sessionTtlSeconds = config.sessionTtlSeconds ?? 86_400;
  const intentTtlSeconds = config.intentTtlSeconds ?? 300;
  const requireTopupIntent = config.requireTopupIntent ?? true;
  const uniqueInvoiceAmount = config.uniqueInvoiceAmount ?? true;
  const uniqueInvoiceMode = config.uniqueInvoiceMode ?? "raw";
  const strictTimestamp = config.strictTimestamp ?? true;
  const requireConfirmed = config.requireConfirmed ?? true;
  const confirmTimeoutMs = config.confirmTimeoutMs ?? 3000;
  const confirmPollIntervalMs = config.confirmPollIntervalMs ?? 250;
  const maxBlockAgeSeconds = config.maxBlockAgeSeconds ?? 600;

  const app = new Hono<{ Bindings: Nano402Env }>();

  app.get("/topup", (c) => {
    const env = (c.env ?? {}) as Nano402Env;
    const payTo = config.payTo ?? env.MERCHANT_NANO_ADDRESS ?? "";
    if (!isValidNanoAddress(payTo)) {
      return c.json(
        { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
        500
      );
    }

    const network: NanoNetwork = config.network ?? env.NANO_NETWORK ?? "nano:mainnet";
    const wsUrl = config.wsUrl ?? env.NANO_WS_URL;

    return c.json({
      payTo: normalizeNanoAddress(payTo),
      network,
      asset: "XNO",
      minTopupXno,
      minTopupRaw: minTopupRaw.toString(),
      sessionTtlSeconds,
      intentTtlSeconds,
      requireTopupIntent,
      intentUrl: "topup/intent",
      ...(wsUrl ? { wsUrl } : {}),
    });
  });

  app.post("/topup/intent", async (c) => {
    const env = (c.env ?? {}) as Nano402Env;
    const payTo = config.payTo ?? env.MERCHANT_NANO_ADDRESS ?? "";
    if (!isValidNanoAddress(payTo)) {
      return c.json(
        { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
        500
      );
    }

    const sessionSecret = config.sessionSecret ?? env.SESSION_SECRET;
    if (!sessionSecret) {
      return c.json(
        { error: "Server misconfigured: missing SESSION_SECRET" },
        500
      );
    }

    let requestedRaw = minTopupRaw;
    const rawText = await c.req.text();
    if (rawText.trim().length > 0) {
      let body: { amountXno?: unknown };
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return c.json({ error: "Request body must be a JSON object" }, 400);
        }
        body = parsed as { amountXno?: unknown };
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }

      if (body.amountXno !== undefined) {
        if (typeof body.amountXno !== "string") {
          return c.json({ error: "amountXno must be a decimal string" }, 400);
        }
        try {
          requestedRaw = xnoToRaw(body.amountXno);
        } catch (err) {
          return c.json(
            { error: err instanceof Error ? err.message : "Invalid amountXno" },
            400
          );
        }
        if (requestedRaw < minTopupRaw) {
          return c.json(
            {
              error: `amountXno must be at least ${minTopupXno} XNO`,
              code: "INSUFFICIENT_AMOUNT",
            },
            400
          );
        }
      }
    }

    const getNow = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    const nowSeconds = getNow();

    let boundSessionId: string | undefined;
    const bearerToken = parseBearerToken(c.req.header("Authorization"));
    if (bearerToken) {
      const verified = await verifySessionToken(bearerToken, sessionSecret, {
        nowSeconds,
      });
      if (!verified.valid) {
        return c.json(
          { error: verified.error, code: "INVALID_SESSION_TOKEN" },
          401
        );
      }
      boundSessionId = verified.payload.sid;
    }

    const normalizedPayTo = normalizeNanoAddress(payTo);
    const network: NanoNetwork = config.network ?? env.NANO_NETWORK ?? "nano:mainnet";
    const invoiceAmount = uniqueInvoiceAmount
      ? generateUniqueInvoiceAmount(requestedRaw, uniqueInvoiceMode)
      : requestedRaw;
    const expiresAt = nowSeconds + intentTtlSeconds;

    const intentToken = await signChallengeToken(
      {
        cid: crypto.randomUUID(),
        r: TOPUP_RESOURCE,
        p: normalizedPayTo,
        a: invoiceAmount.toString(),
        n: network,
        iat: nowSeconds,
        exp: expiresAt,
        ex: uniqueInvoiceAmount,
        ...(boundSessionId ? { sid: boundSessionId } : {}),
      },
      sessionSecret
    );

    const wsUrl = config.wsUrl ?? env.NANO_WS_URL;
    const nanoUri = `nano:${encodeURIComponent(normalizedPayTo)}?amount=${encodeURIComponent(invoiceAmount.toString())}`;

    return c.json({
      intentToken,
      payTo: normalizedPayTo,
      network,
      asset: "XNO",
      amountRaw: invoiceAmount.toString(),
      amountXno: rawToXno(invoiceAmount),
      exactAmount: uniqueInvoiceAmount,
      expiresAt,
      nanoUri,
      ...(boundSessionId ? { sessionId: boundSessionId } : {}),
      ...(wsUrl ? { wsUrl } : {}),
    });
  });

  app.post("/topup", async (c) => {
    const env = (c.env ?? {}) as Nano402Env;
    const payTo = config.payTo ?? env.MERCHANT_NANO_ADDRESS ?? "";
    if (!isValidNanoAddress(payTo)) {
      return c.json(
        { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
        500
      );
    }

    const sessionSecret = config.sessionSecret ?? env.SESSION_SECRET;
    if (!sessionSecret) {
      return c.json(
        { error: "Server misconfigured: missing SESSION_SECRET" },
        500
      );
    }

    const ledger = resolveLedger(config, env);
    if (!ledger) {
      return c.json(
        { error: "Server misconfigured: missing NANO402_LEDGER binding" },
        500
      );
    }

    let body: { block?: unknown; hash?: unknown; intentToken?: unknown };
    try {
      const parsed: unknown = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "Request body must be a JSON object" }, 400);
      }
      body = parsed as { block?: unknown; hash?: unknown; intentToken?: unknown };
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const hasBlock = body.block !== undefined;
    const hasHash = typeof body.hash === "string" && body.hash.trim().length > 0;
    if (!hasBlock && !hasHash) {
      return c.json(
        { error: "Request body must include a signed block or a hash" },
        400
      );
    }

    const getNow = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    const requestReceivedAt = getNow();
    const normalizedPayTo = normalizeNanoAddress(payTo);
    const network: NanoNetwork = config.network ?? env.NANO_NETWORK ?? "nano:mainnet";

    // Validate top-up intent token before touching RPC or crediting funds.
    let intent: StatelessChallengePayload | undefined;
    const rawIntentToken =
      typeof body.intentToken === "string" && body.intentToken.trim().length > 0
        ? body.intentToken.trim()
        : undefined;

    if (requireTopupIntent && !rawIntentToken) {
      return c.json(
        {
          error: "Top-up intentToken is required (request one from POST /topup/intent)",
          code: "INTENT_REQUIRED",
        },
        400
      );
    }

    if (rawIntentToken) {
      const verifiedIntent = await verifyChallengeToken(
        rawIntentToken,
        sessionSecret,
        {
          resource: TOPUP_RESOURCE,
          payTo: normalizedPayTo,
          network,
          nowSeconds: requestReceivedAt,
          minAmountRaw: minTopupRaw,
        }
      );
      if (!verifiedIntent.valid) {
        return c.json(
          { error: verifiedIntent.error, code: verifiedIntent.code },
          verifiedIntent.status
        );
      }
      intent = verifiedIntent.payload;
    }

    // Reuse existing session if a valid Bearer token is provided; reject invalid tokens.
    let sessionId: string;
    const bearerToken = parseBearerToken(c.req.header("Authorization"));
    if (bearerToken) {
      const verified = await verifySessionToken(bearerToken, sessionSecret, {
        nowSeconds: requestReceivedAt,
      });
      if (!verified.valid) {
        return c.json(
          { error: verified.error, code: "INVALID_SESSION_TOKEN" },
          401
        );
      }
      if (intent?.sid && intent.sid !== verified.payload.sid) {
        return c.json(
          {
            error: "Top-up intent belongs to a different session",
            code: "INTENT_SESSION_MISMATCH",
          },
          401
        );
      }
      sessionId = verified.payload.sid;
    } else if (intent?.sid) {
      return c.json(
        {
          error: "Matching Bearer token is required for session-bound top-up intent",
          code: "INVALID_SESSION_TOKEN",
        },
        401
      );
    } else {
      sessionId = `sess_${crypto.randomUUID()}`;
    }

    const proof = {
      block: body.block as NanoSignedStateBlock | undefined,
      hash: hasHash ? String(body.hash).trim() : undefined,
    };

    // Pre-check block replay before touching Nano RPC.
    const candidateHash = resolveCandidateBlockHash(proof);
    if (candidateHash && (await ledger.isBlockClaimed(candidateHash))) {
      return c.json(
        { error: "Block already redeemed", code: "BLOCK_REPLAY" },
        409
      );
    }

    const rpc = resolveRpc(config, env);
    if (!rpc) {
      return c.json(
        { error: "Server misconfigured: missing NANO_RPC_URL" },
        500
      );
    }

    const verification = await verifyAndSettleNanoPayment(rpc, proof, {
      expectedPayTo: normalizedPayTo,
      expectedRawAmount: intent ? BigInt(intent.a) : minTopupRaw,
      exactAmount: intent ? intent.ex : false,
      requireConfirmed,
      confirmTimeoutMs,
      confirmPollIntervalMs,
      minBlockTimestamp: intent?.iat,
      maxBlockAgeSeconds,
      strictTimestamp,
      nowSeconds: getNow,
    });

    if (!verification.valid || !verification.hash || !verification.amountRaw) {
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
      const status = verification.code === "INVALID_PROOF" ? 400 : 402;
      return c.json(
        {
          error: verification.error ?? "Payment verification failed",
          code: verification.code,
        },
        status
      );
    }

    // When strictTimestamp is disabled, never expire block records (prevents hourly replay).
    const blockTtlSeconds = strictTimestamp
      ? Math.max(maxBlockAgeSeconds + 300, 3600)
      : null;
    const creditRes = await ledger.creditFromBlock({
      hash: verification.hash,
      sessionId,
      amountRaw: verification.amountRaw,
      payer: verification.payer,
      intentId: intent?.cid,
      intentExpiresAt: intent?.exp,
      blockTtlSeconds,
      nowSeconds: requestReceivedAt,
    });

    if (!creditRes.credited || !creditRes.balanceRaw) {
      return c.json(
        {
          error: creditRes.error ?? "Failed to credit session",
          code: creditRes.code,
        },
        creditRes.status as 400 | 409
      );
    }

    const issuedAt = getNow();
    const token = await signSessionToken(sessionId, sessionSecret, {
      ttlSeconds: sessionTtlSeconds,
      nowSeconds: issuedAt,
    });

    return c.json({
      sessionId,
      token,
      expiresAt: issuedAt + sessionTtlSeconds,
      creditedRaw: verification.amountRaw,
      creditedXno: rawToXno(verification.amountRaw),
      balanceRaw: creditRes.balanceRaw,
      balanceXno: rawToXno(creditRes.balanceRaw),
      transaction: verification.hash,
      payer: verification.payer,
    });
  });

  app.get("/balance", async (c) => {
    const env = (c.env ?? {}) as Nano402Env;
    const sessionSecret = config.sessionSecret ?? env.SESSION_SECRET;
    if (!sessionSecret) {
      return c.json(
        { error: "Server misconfigured: missing SESSION_SECRET" },
        500
      );
    }

    const ledger = resolveLedger(config, env);
    if (!ledger) {
      return c.json(
        { error: "Server misconfigured: missing NANO402_LEDGER binding" },
        500
      );
    }

    const bearerToken = parseBearerToken(c.req.header("Authorization"));
    if (!bearerToken) {
      return c.json(
        { error: "Missing Bearer token", code: "INVALID_SESSION_TOKEN" },
        401
      );
    }

    const getNow = config.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    const verified = await verifySessionToken(bearerToken, sessionSecret, {
      nowSeconds: getNow(),
    });

    if (!verified.valid) {
      return c.json(
        { error: verified.error, code: "INVALID_SESSION_TOKEN" },
        401
      );
    }

    const bal = await ledger.balance(verified.payload.sid);
    return c.json({
      sessionId: verified.payload.sid,
      balanceRaw: bal.balanceRaw,
      balanceXno: rawToXno(bal.balanceRaw),
      expiresAt: verified.payload.exp,
    });
  });

  return app;
}
