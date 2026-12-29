import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { renderSVG } from "uqr";
import { bytesToHex, nanoAddressToPublicKey } from "./blake2b";
import { renderDemoHtml } from "./demo-html";
import { WIDGET_JS } from "./generated/widget-bundle";
import {
  addWallMessage,
  createDurableObjectLedgerClient,
  listWallMessages,
} from "./ledger-do";
import { nano402, type Nano402PaymentContext } from "./middleware";
import { SandboxNanoRpcClient } from "./sandbox-rpc";
import { createNano402SessionRoutes } from "./sessions-routes";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  type NanoNetwork,
} from "./x402";
export { Nano402Ledger } from "./ledger-do";

export type Bindings = {
  NANO_RPC_URL: string;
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
};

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
    allowHeaders: ["Content-Type", "Authorization", "PAYMENT-SIGNATURE"],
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
      "Cache-Control": "public, max-age=300",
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

app.route("/api/sessions", createNano402SessionRoutes());

app.get("/api/free", (c) => {
  return c.json({ message: "This endpoint is free." });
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
