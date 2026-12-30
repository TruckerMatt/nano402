import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { renderSVG } from "uqr";
import { bytesToHex, nanoAddressToPublicKey } from "./blake2b";
import { verifyChallengeToken, type StatelessChallengePayload } from "./challenge";
import { renderDemoHtml } from "./demo-html";
import { WIDGET_JS } from "./generated/widget-bundle";
import {
  addWallMessage,
  createDurableObjectLedgerClient,
  listWallMessages,
} from "./ledger-do";
import {
  createRpcClientFromEnv,
  nano402,
  type Nano402PaymentContext,
} from "./middleware";
import { isPlaceholderSecret, PLACEHOLDER_SECRET_ERROR } from "./session";
import { SandboxNanoRpcClient } from "./sandbox-rpc";
import { createNano402SessionRoutes } from "./sessions-routes";
import {
  isValidBlockHash,
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  verifyStateBlockContents,
  type NanoNetwork,
} from "./x402";
export { Nano402Ledger } from "./ledger-do";

export type Bindings = {
  NANO_RPC_URL: string;
  NANO_RPC_MIN_AGREEMENT?: string;
  NANO_RPC_MODE?: string;
  NANO_WS_URL?: string;
  NANO_NETWORK?: NanoNetwork;
  MERCHANT_NANO_ADDRESS: string;
  SESSION_SECRET?: string;
  CHALLENGE_SECRET?: string;
  NANO402_LEDGER: DurableObjectNamespace;
};

type Variables = {
  nano402Payment?: Nano402PaymentContext;
  wallInput?: { text: string; author?: string };
};

const NANO_URI_RE =
  /^nano:((?:nano|xrb)_[13][13-9a-km-uw-z]{59})(?:\?amount=(\d+))?$/;
const WALL_MAX_TEXT_LENGTH = 140;
const WALL_MAX_AUTHOR_LENGTH = 32;
const WALL_CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const DEMO_PRICE_XNO = "0.0001";

const DEMO_HTML_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' wss://ws.nano.to https:; frame-ancestors 'none'; base-uri 'self'",
};

/** Carries the challenge or top-up intent token to /api/check-payment, out of URLs and logs. */
const CHALLENGE_HEADER = "X-Nano402-Challenge";
const CHECK_PAYMENT_GRACE_SECONDS = 300;
/** Upper bound on block lookups caused by one /api/check-payment call. */
const CHECK_PAYMENT_MAX_CANDIDATES = 3;

const RETRIABLE_CHECK_RPC_ERROR_RE =
  /rate.?limit|too many|disabled|not allowed|not supported|unavailable|timeout|timed out|overloaded|connection error|fetcherror/i;

const sandboxRpc = new SandboxNanoRpcClient();

function getSandboxSecret(env: Bindings): string | null {
  if (!env.SESSION_SECRET) return null;
  return `nano402:sandbox:${env.SESSION_SECRET}`;
}

function buildServiceManifest() {
  return {
    service: "Nano402 Edge Demo",
    version: "0.4.0",
    x402Version: 2,
    endpoints: {
      health: "/health",
      demo: "/demo",
      widget: "/nano402-widget.js",
      qr: "/api/qr?uri=nano:<merchant_address>?amount=<raw>",
      free: "/api/free",
      paid: `/api/paid (${DEMO_PRICE_XNO} XNO)`,
      wall: `/api/wall (GET list, POST ${DEMO_PRICE_XNO} XNO)`,
      sessionTopup: "/api/sessions/topup",
      sessionTopupIntent: "/api/sessions/topup/intent",
      sessionBalance: "/api/sessions/balance",
      sessionRenew: "POST /api/sessions/renew",
      checkPayment: `/api/check-payment (requires ${CHALLENGE_HEADER})`,
      sandboxPaid: `/api/sandbox/paid (simulated ${DEMO_PRICE_XNO} XNO, nano:test)`,
      sandboxWall: `/api/sandbox/wall (simulated GET list, POST ${DEMO_PRICE_XNO} XNO)`,
      sandboxSessions: "/api/sandbox/sessions/* (simulated nano:test)",
    },
  };
}

function renderDemoForEnv(env: Bindings): Response {
  const merchantAddress = isValidNanoAddress(env.MERCHANT_NANO_ADDRESS)
    ? normalizeNanoAddress(env.MERCHANT_NANO_ADDRESS)
    : "";
  const pubKey = merchantAddress ? nanoAddressToPublicKey(merchantAddress) : null;
  const html = renderDemoHtml({
    merchantAddress,
    merchantPubKeyHex: pubKey ? bytesToHex(pubKey, true) : "",
    network: env.NANO_NETWORK ?? "nano:mainnet",
    priceXno: DEMO_PRICE_XNO,
    wsUrl: env.NANO_WS_URL,
  });
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...DEMO_HTML_HEADERS,
    },
  });
}

function sanitizeWallField(raw: string): string {
  return raw.replace(WALL_CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
}

const validateWallPostInput: MiddlewareHandler<{
  Bindings: Bindings;
  Variables: Variables;
}> = async (c, next) => {
  let body: { text?: unknown; author?: unknown };
  try {
    const parsed: unknown = await c.req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return c.json({ error: "Request body must be a JSON object" }, 400);
    }
    body = parsed as { text?: unknown; author?: unknown };
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  if (typeof body.text !== "string") {
    return c.json({ error: "Message text is required" }, 400);
  }

  const text = sanitizeWallField(body.text);
  if (text.length < 1 || text.length > WALL_MAX_TEXT_LENGTH) {
    return c.json(
      {
        error: `Message text must be between 1 and ${WALL_MAX_TEXT_LENGTH} characters`,
      },
      400
    );
  }

  let author: string | undefined;
  if (body.author !== undefined) {
    if (typeof body.author !== "string") {
      return c.json({ error: "Author must be a string" }, 400);
    }
    const clean = sanitizeWallField(body.author).slice(0, WALL_MAX_AUTHOR_LENGTH);
    if (clean.length > 0) author = clean;
  }

  c.set("wallInput", { text, author });
  return next();
};

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();

app.use(
  "*",
  cors({
    origin: "*",
    exposeHeaders: [
      "PAYMENT-REQUIRED",
      "PAYMENT-RESPONSE",
      "X-Nano402-Balance-Raw",
      "Retry-After",
    ],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "PAYMENT-SIGNATURE",
      CHALLENGE_HEADER,
    ],
  })
);

app.get("/", (c) => {
  const accept = c.req.header("Accept") ?? "";
  if (accept.includes("text/html")) {
    return renderDemoForEnv(c.env);
  }
  return c.json(buildServiceManifest());
});

app.get("/api", (c) => {
  return c.json(buildServiceManifest());
});

app.get("/health", (c) => {
  return c.json({
    ok: true,
    rpcMode: c.env.NANO_RPC_MODE ?? "live",
    network: c.env.NANO_NETWORK ?? "nano:mainnet",
  });
});

app.get("/demo", (c) => {
  return renderDemoForEnv(c.env);
});

app.get("/nano402-widget.js", (c) => {
  return new Response(WIDGET_JS, {
    status: 200,
    headers: {
      "Content-Type": "application/javascript; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

app.get("/api/qr", (c) => {
  const uri = c.req.query("uri") ?? "";
  const match = NANO_URI_RE.exec(uri);
  if (!match || uri.length > 256) {
    return c.json(
      { error: "Invalid uri parameter (expected nano:<address>[?amount=<raw>])" },
      400
    );
  }

  const address = match[1];
  if (!isValidNanoAddress(address)) {
    return c.json({ error: "Invalid Nano address checksum" }, 400);
  }

  const merchant = c.env.MERCHANT_NANO_ADDRESS;
  if (!isValidNanoAddress(merchant)) {
    return c.json(
      { error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" },
      500
    );
  }
  if (normalizeNanoAddress(address) !== normalizeNanoAddress(merchant)) {
    return c.json(
      { error: "QR endpoint only renders URIs for this merchant address" },
      400
    );
  }

  const svg = renderSVG(uri, {
    ecc: "M",
    border: 2,
    pixelSize: 6,
    whiteColor: "#ffffff",
    blackColor: "#0a0e14",
  });

  return new Response(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=300",
    },
  });
});

app.route(
  "/api/sessions",
  createNano402SessionRoutes()
);

app.get("/api/free", (c) => {
  return c.json({ message: "This endpoint is free." });
});

async function postNanoRpc(
  rpcUrl: string,
  body: Record<string, unknown>,
  timeoutMs = 6000
): Promise<Record<string, unknown> | null> {
  const urls = rpcUrl
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const action = body.action;
  for (let i = 0; i < urls.length; i++) {
    const targetUrl = urls[i];
    const hasFallback = i < urls.length - 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) continue;
      const data: unknown = await res.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) continue;
      const record = data as Record<string, unknown>;
      if (hasFallback && typeof record.error === "string") {
        if (
          action === "receivable" ||
          action === "account_history" ||
          RETRIABLE_CHECK_RPC_ERROR_RE.test(record.error) ||
          (action === "block_info" && /block not found/i.test(record.error))
        ) {
          continue;
        }
      }
      return record;
    } catch {
      continue;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

app.get("/api/check-payment", async (c) => {
  c.header("Cache-Control", "no-store");
  const merchantRaw = c.env.MERCHANT_NANO_ADDRESS;
  if (!isValidNanoAddress(merchantRaw)) {
    return c.json({ error: "Server misconfigured: invalid MERCHANT_NANO_ADDRESS" }, 500);
  }
  const rpc = createRpcClientFromEnv(c.env);
  if (!rpc || !c.env.NANO_RPC_URL || !c.env.NANO402_LEDGER) {
    return c.json({ error: "Server misconfigured: missing RPC or ledger binding" }, 500);
  }
  const secrets = [c.env.CHALLENGE_SECRET, c.env.SESSION_SECRET].filter(
    (s): s is string => typeof s === "string" && s.length > 0
  );
  if (secrets.some(isPlaceholderSecret)) {
    return c.json({ error: PLACEHOLDER_SECRET_ERROR }, 500);
  }

  // Only whoever holds the signed challenge may learn which block paid it. Amount and start
  // time come from that challenge, so this cannot be used to look for other people's payments.
  const token = c.req.header(CHALLENGE_HEADER)?.trim() ?? "";
  let challenge: StatelessChallengePayload | null = null;
  for (const secret of secrets) {
    const verified = await verifyChallengeToken(token, secret, {
      payTo: merchantRaw,
      network: c.env.NANO_NETWORK ?? "nano:mainnet",
      nowSeconds: Math.floor(Date.now() / 1000),
      graceSeconds: CHECK_PAYMENT_GRACE_SECONDS,
    });
    if (verified.valid) {
      challenge = verified.payload;
      break;
    }
  }
  if (!challenge || !challenge.ex) {
    return c.json(
      {
        error: `A valid payment challenge is required in the ${CHALLENGE_HEADER} header`,
        code: "CHALLENGE_REQUIRED",
      },
      401
    );
  }
  const amount = challenge.a;
  const since = challenge.iat;

  const merchant = normalizeNanoAddress(merchantRaw);
  const ledger = createDurableObjectLedgerClient(c.env.NANO402_LEDGER, "global");
  let lookups = 0;

  // A hash is reported only when its block is genuine, unclaimed and not older than the challenge.
  const isUsable = async (hash: string): Promise<boolean> => {
    if (await ledger.isBlockClaimed(hash)) return false;
    if (++lookups > CHECK_PAYMENT_MAX_CANDIDATES) return false;
    const info = await rpc.blockInfo(hash);
    if (info.error || !verifyStateBlockContents(hash, info).ok) return false;
    const ts =
      typeof info.local_timestamp === "string" && /^\d+$/.test(info.local_timestamp)
        ? Number(info.local_timestamp)
        : 0;
    return ts >= since - 60;
  };

  // Step A: Check receivable (pending) sends matching exact amount and recency.
  const recData = await postNanoRpc(c.env.NANO_RPC_URL, {
    action: "receivable",
    account: merchant,
    count: 200,
    source: "true",
  });
  const recBlocks = recData?.blocks;
  if (recBlocks && typeof recBlocks === "object" && !Array.isArray(recBlocks)) {
    for (const [hash, info] of Object.entries(recBlocks as Record<string, unknown>)) {
      if (!isValidBlockHash(hash) || !info || typeof info !== "object") continue;
      const entryAmount = (info as { amount?: unknown }).amount;
      if (typeof entryAmount === "string" && entryAmount === amount) {
        const normalizedHash = hash.toUpperCase();
        if (await isUsable(normalizedHash)) {
          return c.json({ found: true, hash: normalizedHash });
        }
      }
    }
  }

  // Step B: Check recent account_history (handles auto-received & self-send blocks).
  const histData = await postNanoRpc(c.env.NANO_RPC_URL, {
    action: "account_history",
    account: merchant,
    count: 10,
  });
  const history = histData?.history;
  if (Array.isArray(history)) {
    for (const item of history) {
      if (!item || typeof item !== "object") continue;
      const entry = item as {
        type?: unknown;
        account?: unknown;
        amount?: unknown;
        local_timestamp?: unknown;
        hash?: unknown;
      };
      if (typeof entry.amount !== "string" || entry.amount !== amount) continue;
      const ts =
        typeof entry.local_timestamp === "string" && /^\d+$/.test(entry.local_timestamp)
          ? Number(entry.local_timestamp)
          : 0;
      if (ts < since - 60) continue;

      let candidateHash: string | null = null;
      if (
        entry.type === "send" &&
        typeof entry.account === "string" &&
        isValidNanoAddress(entry.account) &&
        normalizeNanoAddress(entry.account) === merchant &&
        typeof entry.hash === "string" &&
        isValidBlockHash(entry.hash)
      ) {
        candidateHash = entry.hash.toUpperCase();
      } else if (
        entry.type === "receive" &&
        typeof entry.hash === "string" &&
        isValidBlockHash(entry.hash)
      ) {
        if (++lookups > CHECK_PAYMENT_MAX_CANDIDATES) break;
        const info = await rpc.blockInfo(entry.hash.toUpperCase());
        const contents = info?.contents as { link?: unknown } | undefined;
        if (contents && typeof contents.link === "string" && isValidBlockHash(contents.link)) {
          candidateHash = contents.link.toUpperCase();
        }
      }

      if (candidateHash && (await isUsable(candidateHash))) {
        return c.json({ found: true, hash: candidateHash });
      }
    }
  }

  return c.json({ found: false });
});

app.get(
  "/api/paid",
  nano402({
    priceXno: DEMO_PRICE_XNO,
    maxTimeoutSeconds: 120,
    description: "Protected Nano402 x402 v2 demo endpoint",
  }),
  (c) => {
    const payment = c.get("nano402Payment");
    return c.json({
      message: "Payment accepted! Here is your protected data.",
      mode: "live",
      method: payment?.method ?? "x402",
      transaction: payment?.transaction,
      payer: payment?.payer,
      balanceRaw: payment?.balanceRaw,
      timestamp: new Date().toISOString(),
    });
  }
);

app.get("/api/wall", async (c) => {
  const messages = await listWallMessages(c.env.NANO402_LEDGER, "global");
  return c.json({
    mode: "live",
    network: c.env.NANO_NETWORK ?? "nano:mainnet",
    priceXno: DEMO_PRICE_XNO,
    messages,
  });
});

app.post(
  "/api/wall",
  validateWallPostInput,
  nano402({
    priceXno: DEMO_PRICE_XNO,
    maxTimeoutSeconds: 120,
    description: "Post a message to the Nano402 public wall",
  }),
  async (c) => {
    const wallInput = c.get("wallInput")!;
    const payment = c.get("nano402Payment");
    const result = await addWallMessage(
      c.env.NANO402_LEDGER,
      {
        text: wallInput.text,
        author: wallInput.author,
        transaction: payment?.transaction,
        payer: payment?.payer,
        paidVia: payment?.method ?? "x402",
        amountXno: payment?.amountRaw ? rawToXno(payment.amountRaw) : DEMO_PRICE_XNO,
      },
      "global"
    );
    return c.json(
      {
        mode: "live",
        message: result.message,
        messages: result.messages,
      },
      201
    );
  }
);

// ---------------------------------------------------------------------------
// Isolated Simulated Sandbox Routes (network: nano:test, DO: "sandbox",
// cryptographically domain-separated HMAC secret, ephemeral SandboxNanoRpcClient)
// ---------------------------------------------------------------------------

const sandboxPaywall = (description: string): MiddlewareHandler<{
  Bindings: Bindings;
  Variables: Variables;
}> => {
  return async (c, next) => {
    const sandboxSecret = getSandboxSecret(c.env);
    if (!sandboxSecret) {
      return c.json(
        { error: "Server misconfigured: missing SESSION_SECRET" },
        500
      );
    }
    const middleware = nano402({
      priceXno: DEMO_PRICE_XNO,
      maxTimeoutSeconds: 120,
      description,
      network: "nano:test",
      sessionSecret: sandboxSecret,
      challengeSecret: sandboxSecret,
      rpcClient: sandboxRpc,
      ledger: createDurableObjectLedgerClient(c.env.NANO402_LEDGER, "sandbox"),
    });
    return middleware(c, next);
  };
};

app.get(
  "/api/sandbox/paid",
  sandboxPaywall("Simulated Nano402 x402 v2 sandbox endpoint (nano:test)"),
  (c) => {
    const payment = c.get("nano402Payment");
    return c.json({
      message:
        "Sandbox payment accepted! Real x402 v2 flow verified on Cloudflare Workers.",
      mode: "sandbox",
      network: "nano:test",
      method: payment?.method ?? "x402",
      transaction: payment?.transaction,
      payer: payment?.payer,
      balanceRaw: payment?.balanceRaw,
      timestamp: new Date().toISOString(),
    });
  }
);

app.get("/api/sandbox/wall", async (c) => {
  const messages = await listWallMessages(c.env.NANO402_LEDGER, "sandbox");
  return c.json({
    mode: "sandbox",
    network: "nano:test",
    priceXno: DEMO_PRICE_XNO,
    messages,
  });
});

app.post(
  "/api/sandbox/wall",
  validateWallPostInput,
  sandboxPaywall("Post a message to the simulated Nano402 sandbox wall"),
  async (c) => {
    const wallInput = c.get("wallInput")!;
    const payment = c.get("nano402Payment");
    const result = await addWallMessage(
      c.env.NANO402_LEDGER,
      {
        text: wallInput.text,
        author: wallInput.author,
        transaction: payment?.transaction,
        payer: payment?.payer,
        paidVia: payment?.method ?? "x402",
        amountXno: payment?.amountRaw ? rawToXno(payment.amountRaw) : DEMO_PRICE_XNO,
      },
      "sandbox"
    );
    return c.json(
      {
        mode: "sandbox",
        message: result.message,
        messages: result.messages,
      },
      201
    );
  }
);

app.all("/api/sandbox/sessions/*", async (c) => {
  const sandboxSecret = getSandboxSecret(c.env);
  if (!sandboxSecret) {
    return c.json(
      { error: "Server misconfigured: missing SESSION_SECRET" },
      500
    );
  }
  const subApp = createNano402SessionRoutes({
    network: "nano:test",
    rpcClient: sandboxRpc,
    ledger: createDurableObjectLedgerClient(c.env.NANO402_LEDGER, "sandbox"),
    sessionSecret: sandboxSecret,
  });
  const url = new URL(c.req.url);
  const subPath = url.pathname.slice("/api/sandbox/sessions".length) || "/";
  url.pathname = subPath;
  const rewrittenReq = new Request(url.toString(), c.req.raw);
  return subApp.fetch(rewrittenReq, c.env);
});

export default app;
