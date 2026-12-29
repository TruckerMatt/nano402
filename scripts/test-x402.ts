import { decodePaymentRequired } from "../src/x402";

declare const process: {
  env: Record<string, string | undefined>;
  exitCode?: number;
};

const TARGET = process.env.TARGET_URL ?? "http://127.0.0.1:8787/api/paid";

async function main() {
  const res = await fetch(TARGET);
  if (res.status !== 402) {
    console.log("Unexpected status:", res.status, await res.text());
    return;
  }

  const header = res.headers.get("PAYMENT-REQUIRED");
  if (!header) throw new Error("Missing PAYMENT-REQUIRED header");

  const decoded = decodePaymentRequired(header);
  if (!decoded.ok) {
    throw new Error(`Invalid PAYMENT-REQUIRED header: ${decoded.error}`);
  }

  const terms = decoded.value;
  const accepted = terms.accepts[0];
  console.log("x402 v2 Challenge received:", {
    x402Version: terms.x402Version,
    resource: terms.resource,
    network: accepted.network,
    asset: accepted.asset,
    scheme: accepted.scheme,
    payTo: accepted.payTo,
    amount: accepted.amount,
    amountXno: accepted.extra?.amountXno,
    challengeId: accepted.extra?.challengeId,
    expiresAt: accepted.extra?.expiresAt,
  });

  console.log(
    "Next: sign a send block for",
    accepted.amount,
    "raw to",
    accepted.payTo,
    "and retry with a base64-encoded x402 v2 PAYMENT-SIGNATURE header."
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
