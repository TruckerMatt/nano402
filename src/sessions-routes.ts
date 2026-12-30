import { Hono } from "hono";
import {
  assertUniqueInvoiceMode,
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
import { createRpcClientFromEnv, resolveAudience, type Nano402Env } from "./middleware";
import type { NanoRpcClient, NanoSignedStateBlock } from "./rpc";
import {
  isPlaceholderSecret,
  parseBearerToken,
  PLACEHOLDER_SECRET_ERROR,
  signSessionToken,
  verifySessionToken,
  type VerifySessionTokenResult,
} from "./session";
import {
  DEFAULT_LATE_PROOF_GRACE_SECONDS,
  redeemedBlockTtlSeconds,
  verifyProofForChallenge,
} from "./settlement";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  resolveCandidateBlockHash,
  xnoToRaw,
  type NanoNetwork,
} from "./x402";

export interface Nano402SessionRoutesConfig {
  minTopupXno?: string;
  sessionTtlSeconds?: number;
  /**
   * How long after expiry a session token can still be exchanged for a new one at POST /renew.
   * The balance itself never expires. Defaults to 30 days; 0 turns renewal of expired tokens off.
   */
  renewalGraceSeconds?: number;
  intentTtlSeconds?: number;
  /** Require a signed top-up intent token with unique raw amount (blocks WS front-running). Defaults to true. */
  requireTopupIntent?: boolean;
  /** Add a random raw offset to each top-up intent. Defaults to true. UNSAFE when false. */
  uniqueInvoiceAmount?: boolean;
  /** Only "raw" exists; the guessable "wallet" mode was removed and now throws. */
  uniqueInvoiceMode?: UniqueInvoiceMode;
  /** Reject blocks with missing or zero local_timestamp. Defaults to true. */
  strictTimestamp?: boolean;
  requireConfirmed?: boolean;
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
  maxBlockAgeSeconds?: number;
  /** How long after the intent expired a top-up paid in time may be handed in. Defaults to 3600. */
  lateProofGraceSeconds?: number;
  network?: NanoNetwork;
  payTo?: string;
  wsUrl?: string;
  sessionSecret?: string;
  /** See Nano402Config.audience. Must be the same here. */
  audience?: string;
  rpcClient?: NanoRpcClient;
  ledger?: LedgerClient;
  nowSeconds?: () => number;
}

const TOPUP_RESOURCE = "POST session:topup";
const MAX_INTENT_BODY_LENGTH = 4096;
const DEFAULT_RENEWAL_GRACE_SECONDS = 30 * 86_400;

/** Verifies a session token and that its session was not revoked. */
async function checkSessionToken(
  token: string,
  secret: string,
  ledger: LedgerClient | null,
  options: { nowSeconds: number; expiredGraceSeconds?: number }
): Promise<VerifySessionTokenResult> {
  const verified = await verifySessionToken(token, secret, options);
  if (verified.valid && (await ledger?.isSessionRevoked?.(verified.payload.sid))) {
    return { valid: false, error: "Session revoked" };
  }
  return verified;
}

function resolveRpc(
  config: Nano402SessionRoutesConfig,
  env: Nano402Env
): NanoRpcClient | null {
  return config.rpcClient ?? createRpcClientFromEnv(env);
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
  assertUniqueInvoiceMode(uniqueInvoiceMode);
  const renewalGraceSeconds = Math.max(
    0,
    config.renewalGraceSeconds ?? DEFAULT_RENEWAL_GRACE_SECONDS
  );
  const lateProofGraceSeconds = Math.max(
    0,
    config.lateProofGraceSeconds ?? DEFAULT_LATE_PROOF_GRACE_SECONDS
  );
  const strictTimestamp = config.strictTimestamp ?? true;
  const requireConfirmed = config.requireConfirmed ?? true;
  const confirmTimeoutMs = config.confirmTimeoutMs ?? 3000;
  const confirmPollIntervalMs = config.confirmPollIntervalMs ?? 250;
  const maxBlockAgeSeconds = config.maxBlockAgeSeconds ?? 600;

  const app = new Hono<{ Bindings: Nano402Env }>();

  app.use("*", async (c, next) => {
    const env = (c.env ?? {}) as Nano402Env;
    if (isPlaceholderSecret(config.sessionSecret ?? env.SESSION_SECRET)) {
      return c.json({ error: PLACEHOLDER_SECRET_ERROR }, 500);
    }
    return next();
  });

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
      renewalGraceSeconds,
      renewUrl: "renew",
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
    if (rawText.length > MAX_INTENT_BODY_LENGTH) {
      return c.json({ error: "Request body too large" }, 413);
    }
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
      const verified = await checkSessionToken(
        bearerToken,
        sessionSecret,
        resolveLedger(config, env),
        { nowSeconds }
      );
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
        aud: resolveAudience(config.audience, env, c.req.url),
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
          graceSeconds: lateProofGraceSeconds,
          audience: resolveAudience(config.audience, env, c.req.url),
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
      const verified = await checkSessionToken(bearerToken, sessionSecret, ledger, {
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

    const topupResponse = async (credited: {
      sessionId: string;
      creditedRaw: string;
      balanceRaw: string;
      transaction: string;
      payer?: string;
    }) => {
      const issuedAt = getNow();
      return {
        sessionId: credited.sessionId,
        token: await signSessionToken(credited.sessionId, sessionSecret, {
          ttlSeconds: sessionTtlSeconds,
          nowSeconds: issuedAt,
        }),
        expiresAt: issuedAt + sessionTtlSeconds,
        creditedRaw: credited.creditedRaw,
        creditedXno: rawToXno(credited.creditedRaw),
        balanceRaw: credited.balanceRaw,
        balanceXno: rawToXno(credited.balanceRaw),
        transaction: credited.transaction,
        payer: credited.payer,
      };
    };

    const proof = {
      block: body.block as NanoSignedStateBlock | undefined,
      hash: hasHash ? String(body.hash).trim() : undefined,
    };

    // The same payment for the same intent was already credited, by a request whose response was
    // lost or by a parallel one. Hand out that session again without crediting anything.
    const findCredited = async (hash: string) => {
      const earlier = intent
        ? await ledger.findTopup?.({ hash, challengeId: intent.cid })
        : undefined;
      if (
        !earlier?.found ||
        !earlier.sessionId ||
        !earlier.creditedRaw ||
        (intent?.sid && intent.sid !== earlier.sessionId) ||
        (await ledger.isSessionRevoked?.(earlier.sessionId))
      ) {
        return null;
      }
      return topupResponse({
        sessionId: earlier.sessionId,
        creditedRaw: earlier.creditedRaw,
        balanceRaw: earlier.balanceRaw ?? "0",
        transaction: hash,
        payer: earlier.payer,
      });
    };

    // Pre-check block replay before touching Nano RPC.
    const candidateHash = resolveCandidateBlockHash(proof);
    if (candidateHash && (await ledger.isBlockClaimed(candidateHash))) {
      const credited = await findCredited(candidateHash);
      if (credited) return c.json(credited);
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

    const verification = await verifyProofForChallenge(
      rpc,
      proof,
      {
        expectedPayTo: normalizedPayTo,
        expectedRawAmount: intent ? BigInt(intent.a) : minTopupRaw,
        exactAmount: intent ? intent.ex : false,
        requireConfirmed,
        confirmTimeoutMs,
        confirmPollIntervalMs,
        maxBlockAgeSeconds,
        strictTimestamp,
        nowSeconds: getNow,
      },
      intent
        ? {
            issuedAt: intent.iat,
            expiresAt: intent.exp,
            late: requestReceivedAt >= intent.exp,
            graceSeconds: lateProofGraceSeconds,
          }
        : null
    );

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

    const blockTtlSeconds = redeemedBlockTtlSeconds({
      strictTimestamp,
      maxBlockAgeSeconds,
      lateProofGraceSeconds,
      challengeLifetimeSeconds: intent ? intent.exp - intent.iat : 0,
    });
    const creditRes = await ledger.creditFromBlock({
      hash: verification.hash,
      sessionId,
      amountRaw: verification.amountRaw,
      payer: verification.payer,
      intentId: intent?.cid,
      intentExpiresAt: intent ? intent.exp + lateProofGraceSeconds : undefined,
      blockTtlSeconds,
      nowSeconds: requestReceivedAt,
    });

    if (!creditRes.credited || !creditRes.balanceRaw) {
      if (creditRes.code === "BLOCK_REPLAY" || creditRes.code === "INTENT_REDEEMED") {
        const credited = await findCredited(verification.hash);
        if (credited) return c.json(credited);
      }
      return c.json(
        {
          error: creditRes.error ?? "Failed to credit session",
          code: creditRes.code,
        },
        creditRes.status as 400 | 409
      );
    }

    return c.json(
      await topupResponse({
        sessionId,
        creditedRaw: verification.amountRaw,
        balanceRaw: creditRes.balanceRaw,
        transaction: verification.hash,
        payer: verification.payer,
      })
    );
  });

  // Exchanges a valid or recently expired token for a fresh one of the same session. The
  // signature is always required, and a revoked session can never be renewed.
  app.post("/renew", async (c) => {
    const env = (c.env ?? {}) as Nano402Env;
    const sessionSecret = config.sessionSecret ?? env.SESSION_SECRET;
    if (!sessionSecret) {
      return c.json({ error: "Server misconfigured: missing SESSION_SECRET" }, 500);
    }
    const ledger = resolveLedger(config, env);
    if (!ledger) {
      return c.json(
        { error: "Server misconfigured: missing NANO402_LEDGER binding" },
        500
      );
    }
    if (!ledger.isSessionRevoked) {
      return c.json(
        {
          error: "This server's ledger cannot check revoked sessions, so renewal is off",
          code: "RENEWAL_UNSUPPORTED",
        },
        501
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
    const nowSeconds = getNow();
    const verified = await checkSessionToken(bearerToken, sessionSecret, ledger, {
      nowSeconds,
      expiredGraceSeconds: renewalGraceSeconds,
    });
    if (!verified.valid) {
      return c.json({ error: verified.error, code: "INVALID_SESSION_TOKEN" }, 401);
    }

    const sessionId = verified.payload.sid;
    const { balanceRaw } = await ledger.balance(sessionId);
    c.header("Cache-Control", "no-store");
    return c.json({
      sessionId,
      token: await signSessionToken(sessionId, sessionSecret, {
        ttlSeconds: sessionTtlSeconds,
        nowSeconds,
      }),
      expiresAt: nowSeconds + sessionTtlSeconds,
      balanceRaw,
      balanceXno: rawToXno(balanceRaw),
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
    const verified = await checkSessionToken(bearerToken, sessionSecret, ledger, {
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
