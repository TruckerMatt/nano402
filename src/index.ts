import { Hono } from "hono";
import { cors } from "hono/cors";
import { renderSVG } from "uqr";
import { renderDemoHtml } from "./demo-html";
import { WIDGET_JS } from "./generated/widget-bundle";
import { nano402 } from "./middleware";
import { createNano402SessionRoutes } from "./sessions-routes";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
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

const NANO_URI_RE =
  /^nano:((?:nano|xrb)_[13][13-9a-km-uw-z]{59})(?:\?amount=(\d+))?$/;

const app = new Hono<{ Bindings: Bindings }>();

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
  return c.json({
    service: "Nano402 Edge Demo",
    version: "0.4.0",
    x402Version: 2,
    endpoints: {
      health: "/health",
      demo: "/demo",
      widget: "/nano402-widget.js",
      qr: "/api/qr?uri=nano:<merchant_address>?amount=<raw>",
      free: "/api/free",
      paid: "/api/paid (0.0001 XNO)",
      sessionTopup: "/api/sessions/topup",
      sessionTopupIntent: "/api/sessions/topup/intent",
      sessionBalance: "/api/sessions/balance",
    },
  });
});

app.get("/health", (c) => {
  return c.json({
    ok: true,
    rpcMode: c.env.NANO_RPC_MODE ?? "live",
    network: c.env.NANO_NETWORK ?? "nano:mainnet",
  });
});

app.get("/demo", (c) => {
  return c.html(renderDemoHtml());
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
    priceXno: "0.0001",
    maxTimeoutSeconds: 120,
    description: "Protected Nano402 x402 v2 demo endpoint",
  }),
  (c) => {
    return c.json({
      message: "Payment accepted! Here is your protected data.",
      timestamp: new Date().toISOString(),
    });
  }
);

export default app;
