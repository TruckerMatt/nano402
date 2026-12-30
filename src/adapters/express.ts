import {
  generateUniqueInvoiceAmount,
  signChallengeToken,
} from "../challenge";
import { InMemoryLedgerClient, type LedgerClient } from "../ledger-do";
import { HttpNanoRpcClient, type NanoRpcClient } from "../rpc";
import {
  isPlaceholderSecret,
  parseBearerToken,
  PLACEHOLDER_SECRET_ERROR,
  verifySessionToken,
} from "../session";
import {
  createNano402SessionRoutes,
  type Nano402SessionRoutesConfig,
} from "../sessions-routes";
import { releaseFailedPayment, settlePaymentHeader } from "../settlement";
import {
  buildPaymentRequired,
  encodePaymentRequired,
  encodePaymentResponse,
  isValidNanoAddress,
  normalizeNanoAddress,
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
  /** Parsed by express.json() when that is installed. */
  body?: unknown;
}

export interface ExpressLikeResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): ExpressLikeResponse;
  json(body: unknown): unknown;
  /** Present on real Express/Node responses; used to detect a failed paid handler. */
  statusCode?: number;
  on?(event: string, listener: () => void): unknown;
  end?(...args: unknown[]): unknown;
}

export type ExpressNextFunction = (err?: unknown) => void;

export interface ExpressNano402Options {
  payTo: string;
  priceXno: string;
  /** One RPC URL, or several separated by commas (then 2 of them must agree). */
  rpcUrl?: string;
  rpcClient?: NanoRpcClient;
  /**
   * Where payments and balances are stored. Defaults to memory shared by all Nano402 Express
   * handlers in this process: a restart forgets every prepaid balance and redeemed block, so
   * use a persistent ledger in production.
   */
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
  /** See Nano402Config.lateProofGraceSeconds. Defaults to 3600. */
  lateProofGraceSeconds?: number;
  sessionSecret?: string;
  challengeSecret?: string;
  /**
   * Name of this site, see Nano402Config.audience. Defaults to the Host header, which a client
   * can forge on most Node servers, so set it when another site shares the secret and address.
   */
  audience?: string;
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

/** A failed reply waits at most this long for the ledger to take the payment back. */
const RELEASE_TIMEOUT_MS = 5000;

let sharedMemoryLedger: InMemoryLedgerClient | null = null;
let processSecret: string | null = null;

/** One ledger per process, so that sessions and redeemed blocks are shared by all routes. */
function defaultLedger(): LedgerClient {
  if (!sharedMemoryLedger) {
    sharedMemoryLedger = new InMemoryLedgerClient();
    console.warn(
      "nano402: no ledger configured, keeping payments and prepaid balances in memory only. They are lost on restart; pass a persistent ledger in production."
    );
  }
  return sharedMemoryLedger;
}

/** Random per-process secret, so that unpaid 402 responses never have to be stored. */
function defaultChallengeSecret(): string {
  if (!processSecret) {
    processSecret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0")
    ).join("");
  }
  return processSecret;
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
  const ledger = opts.ledger ?? defaultLedger();
  const rpc =
    opts.rpcClient ??
    (opts.rpcUrl ? new HttpNanoRpcClient(opts.rpcUrl) : null);
  // With a custom ledger but no secret, challenges are stored in that ledger, because several
  // processes may share it. With the in-memory default a per-process secret does the job.
  const challengeSecret =
    opts.challengeSecret ??
    opts.sessionSecret ??
    (opts.ledger ? undefined : defaultChallengeSecret());
  if (isPlaceholderSecret(challengeSecret) || isPlaceholderSecret(opts.sessionSecret)) {
    throw new Error(PLACEHOLDER_SECRET_ERROR);
  }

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

      const audience = opts.audience || host?.toLowerCase();
      const getNow = opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
      const requestReceivedAt = getNow();

      // A handler that answers 5xx (also via next(err)) delivered nothing: give the payment back.
      const runPaidHandler = (
        paid: Parameters<typeof releaseFailedPayment>[1]
      ): void => {
        let released: Promise<void> | null = null;
        const releaseOnce = () => (released ??= releaseFailedPayment(ledger, paid));
        const failed = () => (res.statusCode ?? 200) >= 500;
        // Release before the reply goes out, or an immediate retry would still be refused.
        const end = res.end;
        if (typeof end === "function") {
          let ended = false;
          res.end = function (this: unknown, ...args: unknown[]) {
            if (ended) return res;
            if (!failed()) return end.apply(res, args);
            ended = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const limit = new Promise<void>((resolve) => {
              timer = setTimeout(resolve, RELEASE_TIMEOUT_MS);
            });
            void Promise.race([releaseOnce(), limit]).then(() => {
              clearTimeout(timer);
              end.apply(res, args);
            });
            return res;
          };
        }
        res.on?.("finish", () => {
          if (failed()) void releaseOnce();
        });
        next();
      };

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
            return runPaidHandler({
              method: "session",
              sessionId: verified.payload.sid,
              costRaw: requiredRaw.toString(),
            });
          }
        }
      }

      // 2. x402 v2 PAYMENT-SIGNATURE verification & settlement
      const sigHeader = getHeader(req.headers, "payment-signature");
      if (sigHeader) {
        const settled = await settlePaymentHeader(sigHeader, {
          ledger,
          rpc,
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
          lateProofGraceSeconds: opts.lateProofGraceSeconds,
          requestReceivedAt,
          nowSeconds: getNow,
        });

        if (!settled.ok) {
          if (settled.retryAfterSeconds !== undefined) {
            res.setHeader("Retry-After", String(settled.retryAfterSeconds));
          }
          return res.status(settled.status).json({
            error: settled.error,
            ...(settled.code ? { code: settled.code } : {}),
          });
        }

        res.setHeader(
          "PAYMENT-RESPONSE",
          encodePaymentResponse({
            success: true,
            transaction: settled.hash,
            network,
            payer: settled.payer,
          })
        );
        return runPaidHandler({
          method: "x402",
          hash: settled.hash,
          challengeId: settled.challengeId,
        });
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
            ...(audience ? { aud: audience } : {}),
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

export interface ExpressNano402SessionOptions
  extends Omit<Nano402SessionRoutesConfig, "payTo" | "sessionSecret"> {
  payTo: string;
  sessionSecret: string;
  /** One RPC URL, or several separated by commas. Ignored when rpcClient is given. */
  rpcUrl?: string;
}

function isPlainHost(host: string | undefined): host is string {
  return host !== undefined && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host);
}

async function readRequestBody(req: ExpressLikeRequest): Promise<string | null> {
  if (req.body !== undefined) {
    return typeof req.body === "string" ? req.body : JSON.stringify(req.body);
  }
  const stream = req as unknown as AsyncIterable<Uint8Array | string>;
  if (typeof stream[Symbol.asyncIterator] !== "function") return "";
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    if (text.length > 16_384) return null;
  }
  return text + decoder.decode();
}

/**
 * Prepaid session routes for Express: GET/POST /topup, POST /topup/intent, POST /renew and
 * GET /balance. Mount them with app.use("/api/sessions", expressNano402Sessions({...})) and give
 * expressNano402() the same ledger and sessionSecret.
 */
export function expressNano402Sessions(opts: ExpressNano402SessionOptions) {
  const { rpcUrl, ...config } = opts;
  if (!opts.sessionSecret || isPlaceholderSecret(opts.sessionSecret)) {
    throw new Error(PLACEHOLDER_SECRET_ERROR);
  }
  const routes = createNano402SessionRoutes({
    ...config,
    ledger: opts.ledger ?? defaultLedger(),
    rpcClient: opts.rpcClient ?? (rpcUrl ? new HttpNanoRpcClient(rpcUrl) : undefined),
  });

  return async (
    req: ExpressLikeRequest,
    res: ExpressLikeResponse,
    next: ExpressNextFunction
  ) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const path = (req.path ?? req.url ?? "/").split("?")[0];
      const host = req.get?.("host") ?? getHeader(req.headers, "host");
      const headers = new Headers();
      for (const name of ["authorization", "content-type"]) {
        const value = getHeader(req.headers, name);
        if (value !== undefined) headers.set(name, value);
      }
      let body: string | undefined;
      if (method === "POST") {
        const text = await readRequestBody(req);
        if (text === null) return res.status(413).json({ error: "Request body too large" });
        body = text;
      }
      const response = await routes.fetch(
        new Request(`http://${isPlainHost(host) ? host : "localhost"}${path}`, {
          method,
          headers,
          body,
        })
      );
      if (response.status === 404) return next();
      const retryAfter = response.headers.get("Retry-After");
      if (retryAfter) res.setHeader("Retry-After", retryAfter);
      return res.status(response.status).json(await response.json());
    } catch (err) {
      return next(err);
    }
  };
}
