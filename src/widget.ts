import type { NanoSignedStateBlock } from "./rpc";
import { renderSVG } from "uqr";
import { watchAccountConfirmations } from "./ws-listener";
import {
  decodePaymentRequired,
  encodeBase64Json,
  fetchWithPaymentProof,
  isValidBlockHash,
  isValidNanoAddress,
  normalizeNanoAddress,
  paymentSubmitUrl,
  rawToXno,
  type PaymentPayload,
} from "./x402";

export interface WebNanoSendResponse {
  hash: string;
  block?: NanoSignedStateBlock;
  amountRaw?: string;
}

export interface WebNanoProvider {
  isWebNano?: boolean;
  send(params: {
    to: string;
    amountRaw?: string;
    amountXno?: string;
    memo?: string;
  }): Promise<WebNanoSendResponse>;
}

export interface Nano402WidgetOptions {
  wsUrl?: string;
  /**
   * Optional fallback endpoint returning { found: boolean, hash?: string }, for mobile browsers
   * that miss the live feed. It gets the challenge in the X-Nano402-Challenge header.
   */
  pollUrl?: string;
  /** Optional WebNano Web/Mobile PWA base URL for exact-raw popup payments when window.nano is absent. */
  webWalletUrl?: string;
  fetchImpl?: typeof fetch;
  title?: string;
  /** Attempt window.nano.send() before opening the modal (great for auto-approved sites). Defaults to false. */
  autoPayWithWebNano?: boolean;
}

function getWebNanoProvider(): WebNanoProvider | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { nano?: WebNanoProvider }).nano;
  if (candidate && candidate.isWebNano && typeof candidate.send === "function") {
    return candidate;
  }
  return null;
}

export function renderPaymentQrSvg(nanoUri: string): string {
  return renderSVG(nanoUri, {
    ecc: "M",
    border: 2,
    pixelSize: 6,
    whiteColor: "#ffffff",
    blackColor: "#0a0e14",
  });
}

function isSafeWsUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "wss:") return true;
    if (
      parsed.protocol === "ws:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isSafePollUrl(url: string): boolean {
  if (url.startsWith("/") && !url.startsWith("//")) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeSafeWebWalletUrl(url: string): { base: string; origin: string } | null {
  try {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === "https:";
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]");
    if (!isHttps && !isLocalHttp) return null;
    return { base: parsed.toString().replace(/\/+$/, ""), origin: parsed.origin };
  } catch {
    return null;
  }
}

function randomReqId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function buildMergedHeaders(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  extra: Record<string, string>
): Headers {
  const headers = new Headers(
    input instanceof Request ? input.headers : undefined
  );
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      headers.set(key, value);
    });
  }
  for (const [k, v] of Object.entries(extra)) {
    headers.set(k, v);
  }
  return headers;
}

const TERMINAL_ERROR_CODES = new Set([
  "CHALLENGE_EXPIRED",
  "CHALLENGE_REDEEMED",
  "CHALLENGE_INVALID",
  "CHALLENGE_MISMATCH",
]);

const REJECTED_HASH_CODES = new Set([
  "BLOCK_TOO_OLD",
  "AMOUNT_MISMATCH",
  "DESTINATION_MISMATCH",
  "WRONG_SUBTYPE",
  "BLOCK_REPLAY",
  "INVALID_PROOF",
  "BLOCK_MISMATCH",
  "INSUFFICIENT_AMOUNT",
  "TIMESTAMP_INVALID",
  "AMOUNT_UNVERIFIABLE",
]);

interface PaidProof {
  hash: string;
  block?: NanoSignedStateBlock;
}

export function createNano402BrowserFetch(
  defaultOpts: Nano402WidgetOptions = {}
) {
  const baseFetch =
    defaultOpts.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  return async function nano402Fetch(
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> {
    const firstInput = (
      input instanceof Request ? input.clone() : input
    ) as RequestInfo | URL;
    const retryInput = (
      input instanceof Request ? input.clone() : input
    ) as RequestInfo | URL;

    const res = await baseFetch(firstInput, init);
    if (res.status !== 402) return res;
    // Throws when the request ended up on another site, before anything is paid.
    const submitUrl = paymentSubmitUrl(
      input,
      init?.method ?? (input instanceof Request ? input.method : "GET"),
      res
    );

    const header = res.headers.get("PAYMENT-REQUIRED");
    if (!header) {
      throw new Error("402 response missing PAYMENT-REQUIRED header");
    }

    const decoded = decodePaymentRequired(header);
    if (!decoded.ok) {
      throw new Error(`Invalid x402 v2 PAYMENT-REQUIRED header: ${decoded.error}`);
    }

    const accepted = decoded.value.accepts[0];
    if (!accepted || !isValidNanoAddress(accepted.payTo)) {
      throw new Error("PAYMENT-REQUIRED contains invalid payment requirements");
    }

    const payTo = normalizeNanoAddress(accepted.payTo);
    const amountRaw = accepted.amount;
    const amountBigInt = BigInt(amountRaw);
    // Never trust accepted.extra.amountXno (could be spoofed); always derive from raw amount.
    const amountXno = rawToXno(amountBigInt);
    const exactAmount = accepted.extra?.exactAmount === true;
    const challengeId =
      typeof accepted.extra?.challengeId === "string" &&
      accepted.extra.challengeId.trim().length > 0
        ? accepted.extra.challengeId.trim()
        : undefined;
    const expiresAt =
      typeof accepted.extra?.expiresAt === "number"
        ? accepted.extra.expiresAt
        : Math.floor(Date.now() / 1000) + accepted.maxTimeoutSeconds;

    // Reject already-expired challenges BEFORE attempting autoPayWithWebNano or creating UI/timers.
    if (expiresAt <= Math.floor(Date.now() / 1000)) {
      throw new Error("Payment challenge expired");
    }

    const windowWsUrl =
      typeof window !== "undefined"
        ? ((window as unknown as { NANO402_WS_URL?: string }).NANO402_WS_URL ??
          undefined)
        : undefined;
    const rawWsUrl =
      defaultOpts.wsUrl ??
      (typeof accepted.extra?.wsUrl === "string"
        ? accepted.extra.wsUrl
        : undefined) ??
      windowWsUrl;
    const wsUrl = rawWsUrl && isSafeWsUrl(rawWsUrl) ? rawWsUrl : undefined;

    const windowPollUrl =
      typeof window !== "undefined"
        ? ((window as unknown as { NANO402_POLL_URL?: string }).NANO402_POLL_URL ??
          undefined)
        : undefined;
    const rawPollUrl = defaultOpts.pollUrl ?? windowPollUrl;
    const pollUrl = rawPollUrl && isSafePollUrl(rawPollUrl) ? rawPollUrl : undefined;

    const windowWebWalletUrl =
      typeof window !== "undefined"
        ? ((window as unknown as { NANO402_WEB_WALLET_URL?: string })
            .NANO402_WEB_WALLET_URL ?? undefined)
        : undefined;
    const rawWebWalletUrl = defaultOpts.webWalletUrl ?? windowWebWalletUrl;
    const webWalletTarget =
      accepted.network === "nano:mainnet" && rawWebWalletUrl
        ? normalizeSafeWebWalletUrl(rawWebWalletUrl)
        : null;

    const nanoUri = `nano:${encodeURIComponent(payTo)}?amount=${encodeURIComponent(amountRaw)}`;
    // Beta and test challenges carry a real mainnet address: a QR code or wallet link for them
    // would make people send real money.
    const isMainnet = accepted.network === "nano:mainnet";

    // Only offer WebNano on mainnet (prevents burning mainnet XNO on beta/test challenges).
    const webNano =
      accepted.network === "nano:mainnet" ? getWebNanoProvider() : null;
    const memo =
      decoded.value.resource.description ?? `Pay ${decoded.value.resource.url}`;

    const trySubmitProof = async (proof: PaidProof): Promise<Response> => {
      const payload: PaymentPayload = {
        x402Version: 2,
        accepted,
        payload: {
          hash: proof.hash.trim().toUpperCase(),
          ...(proof.block ? { block: proof.block } : {}),
          challengeId,
        },
        resource: decoded.value.resource,
      };
      const retryHeaders = buildMergedHeaders(retryInput, init, {
        "PAYMENT-SIGNATURE": encodeBase64Json(payload),
      });
      const target =
        submitUrl === undefined
          ? retryInput
          : retryInput instanceof Request
            ? new Request(submitUrl, retryInput.clone() as unknown as RequestInit)
            : submitUrl;
      return fetchWithPaymentProof(baseFetch, target, {
        ...init,
        headers: retryHeaders,
      });
    };

    // Track already-broadcast proof so neither auto-pay nor modal retry ever double-spends!
    let sentProof: PaidProof | null = null;
    let initialError = "";
    let initialTerminalError = false;

    if (defaultOpts.autoPayWithWebNano && webNano) {
      try {
        const sent = await webNano.send({ to: payTo, amountRaw, memo });
        if (typeof sent?.hash === "string" && isValidBlockHash(sent.hash)) {
          sentProof = {
            hash: sent.hash.trim().toUpperCase(),
            block: sent.block,
          };
          const autoRes = await trySubmitProof(sentProof);
          if (autoRes.ok) {
            return autoRes;
          }
          // Payment ALREADY broadcast! Preserve sentProof and open modal in retry-verification mode.
          initialError = `Payment sent, but verification failed (HTTP ${autoRes.status})`;
          try {
            const errBody = (await autoRes.clone().json()) as {
              error?: string;
              code?: string;
            };
            if (errBody.error) initialError = errBody.error;
            if (errBody.code && TERMINAL_ERROR_CODES.has(errBody.code)) {
              initialTerminalError = true;
            }
          } catch {
            // Keep HTTP error message
          }
        }
      } catch (err) {
        if (sentProof) {
          // webNano.send() succeeded; trySubmitProof() threw network error — preserve proof!
          initialError =
            err instanceof Error
              ? `Payment sent, retry verification: ${err.message}`
              : "Payment sent, but network error occurred during verification.";
        }
        // Otherwise user rejected / locked / over cap — fall through cleanly to modal.
      }
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      let terminalError = initialTerminalError;
      let submitting = false;
      let awaitingWebNano = false;
      let expiredWhileAwaiting = false;
      let stopWs: (() => void) | null = null;
      let countdownTimer: ReturnType<typeof setInterval> | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;
      let polling = false;
      let activeWebWalletReqId: string | null = null;
      let webWalletPopup: Window | null = null;
      let popupCloseTimer: ReturnType<typeof setInterval> | null = null;
      let onWebWalletMessage: ((evt: MessageEvent) => void) | null = null;
      const rejectedHashes = new Set<string>();

      const modal = document.createElement("div");
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      modal.style.cssText =
        "position:fixed;inset:0;background:rgba(4,8,16,.78);backdrop-filter:blur(4px);display:grid;place-items:center;z-index:9999;font-family:system-ui,-apple-system,sans-serif;padding:16px";

      const card = document.createElement("div");
      card.style.cssText =
        "background:#0f172a;color:#f8fafc;border:1px solid #1e293b;padding:24px;border-radius:16px;width:100%;max-width:380px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.55)";

      const titleEl = document.createElement("h3");
      titleEl.style.cssText = "margin:0 0 6px;font-size:18px;font-weight:700";
      titleEl.textContent = defaultOpts.title ?? "Pay with Nano (XNO)";

      const amountEl = document.createElement("p");
      amountEl.style.cssText =
        "margin:0 0 12px;font-size:20px;font-weight:700;color:#38bdf8;overflow-wrap:anywhere;word-break:break-word;line-height:1.25";
      amountEl.title = `${amountRaw} raw`;
      amountEl.textContent = `${amountXno} XNO`;

      let webNanoBtn: HTMLButtonElement | null = null;
      if (webNano) {
        webNanoBtn = document.createElement("button");
        webNanoBtn.type = "button";
        webNanoBtn.style.cssText =
          "width:100%;padding:10px 14px;margin:0 0 12px;border-radius:10px;border:none;background:#10b981;color:#022c22;font-size:13px;font-weight:700;cursor:pointer";
        webNanoBtn.textContent = sentProof
          ? "Retry Verification (Already Paid)"
          : "Pay with WebNano (1-Click)";
        if (terminalError) {
          webNanoBtn.disabled = true;
        }
      }

      let webWalletBtn: HTMLButtonElement | null = null;
      if (!webNano && webWalletTarget) {
        webWalletBtn = document.createElement("button");
        webWalletBtn.type = "button";
        webWalletBtn.style.cssText =
          "width:100%;padding:10px 14px;margin:0 0 12px;border-radius:10px;border:none;background:#10b981;color:#022c22;font-size:13px;font-weight:700;cursor:pointer";
        webWalletBtn.textContent = sentProof
          ? "Retry Verification (Already Paid)"
          : "Pay with WebNano Web (Exact Raw)";
        if (terminalError) {
          webWalletBtn.disabled = true;
        }
      }

      const qrWrap = document.createElement("div");
      qrWrap.style.cssText =
        "background:#fff;border-radius:12px;padding:10px;display:inline-block;margin:0 auto 12px";

      if (isMainnet) {
        const qrImg = document.createElement("img");
        qrImg.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(renderPaymentQrSvg(nanoUri))}`;
        qrImg.alt = "Nano payment QR code";
        qrImg.width = 180;
        qrImg.height = 180;
        qrImg.style.cssText = "display:block;width:180px;height:180px";
        qrWrap.appendChild(qrImg);
      } else {
        const warning = document.createElement("p");
        warning.style.cssText = "margin:0;font-size:13px;font-weight:700;color:#b91c1c";
        warning.textContent = `Test network (${accepted.network}). Do not send real XNO.`;
        qrWrap.appendChild(warning);
      }

      const rawEl = document.createElement("p");
      rawEl.style.cssText =
        "margin:0 0 8px;font-size:11px;font-family:ui-monospace,monospace;color:#94a3b8;word-break:break-all";
      rawEl.textContent = `Exact amount: ${amountRaw} raw`;

      const addrEl = document.createElement("p");
      addrEl.style.cssText =
        "margin:0 0 10px;font-size:11px;font-family:ui-monospace,monospace;color:#cbd5e1;word-break:break-all;background:#020617;padding:8px 10px;border-radius:8px;border:1px solid #1e293b";
      addrEl.textContent = payTo;

      const actionsRow = document.createElement("div");
      actionsRow.style.cssText =
        "display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-bottom:12px";

      const makeCopyButton = (label: string, value: string): HTMLButtonElement => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.style.cssText =
          "padding:8px 12px;border-radius:8px;border:1px solid #334155;background:#1e293b;color:#f1f5f9;font-size:12px;cursor:pointer";
        btn.textContent = label;
        btn.onclick = async () => {
          try {
            await navigator.clipboard.writeText(value);
            btn.textContent = "Copied!";
            setTimeout(() => {
              btn.textContent = label;
            }, 1500);
          } catch {
            btn.textContent = "Copy failed";
          }
        };
        return btn;
      };

      const walletLink = document.createElement("a");
      walletLink.href = nanoUri;
      walletLink.style.cssText =
        "display:inline-block;padding:8px 14px;background:#209ce9;color:#fff;border-radius:8px;text-decoration:none;font-size:12px;font-weight:600";
      walletLink.textContent = "Open in Nano Wallet";

      if (isMainnet) {
        actionsRow.appendChild(makeCopyButton("Copy Address", payTo));
        actionsRow.appendChild(makeCopyButton("Copy Raw Amount", amountRaw));
        actionsRow.appendChild(walletLink);
      }

      const idleStatusText = () =>
        terminalError
          ? "This challenge is no longer valid. Cancel and retry."
          : sentProof
            ? "Payment already sent — click Retry Verification above."
            : wsUrl
              ? "Listening live for your Nano confirmation..."
              : "After sending, paste your 64-character block hash below.";

      const statusEl = document.createElement("p");
      statusEl.style.cssText = "margin:0 0 8px;font-size:12px;color:#94a3b8";
      statusEl.textContent = idleStatusText();

      const timerEl = document.createElement("p");
      timerEl.style.cssText = "margin:0 0 12px;font-size:11px;color:#64748b";

      const form = document.createElement("form");
      form.style.cssText = "display:flex;gap:6px;margin-bottom:10px";

      const hashInput = document.createElement("input");
      hashInput.type = "text";
      hashInput.placeholder = "Block hash (64 hex chars)";
      hashInput.autocomplete = "off";
      hashInput.spellcheck = false;
      if (sentProof) {
        hashInput.value = sentProof.hash;
      }
      hashInput.style.cssText =
        "flex:1;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid #334155;background:#020617;color:#f8fafc;font-size:12px;font-family:ui-monospace,monospace";

      const verifyBtn = document.createElement("button");
      verifyBtn.type = "submit";
      verifyBtn.style.cssText =
        "padding:8px 12px;border-radius:8px;border:none;background:#10b981;color:#022c22;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap";
      verifyBtn.textContent = "Verify & Unlock";
      if (terminalError) {
        verifyBtn.disabled = true;
      }

      form.appendChild(hashInput);
      form.appendChild(verifyBtn);

      const errorEl = document.createElement("p");
      errorEl.style.cssText =
        "margin:0 0 8px;font-size:12px;color:#fb7185;min-height:16px;overflow-wrap:anywhere;word-break:break-word";
      if (initialError) {
        errorEl.textContent = initialError;
      }

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.style.cssText =
        "background:none;border:1px solid #334155;color:#cbd5e1;padding:6px 14px;border-radius:8px;font-size:12px;cursor:pointer";
      cancelBtn.textContent = "Cancel";

      const elements: HTMLElement[] = [titleEl, amountEl];
      if (webNanoBtn) elements.push(webNanoBtn);
      if (webWalletBtn) elements.push(webWalletBtn);
      elements.push(
        qrWrap,
        rawEl,
        addrEl,
        actionsRow,
        statusEl,
        timerEl,
        form,
        errorEl,
        cancelBtn
      );
      for (const el of elements) {
        card.appendChild(el);
      }
      modal.appendChild(card);
      document.body.appendChild(modal);

      const onKeyDown = (evt: KeyboardEvent) => {
        if (evt.key === "Escape") {
          fail(new Error("Payment cancelled by user"));
        }
      };

      const stopListening = () => {
        if (stopWs) {
          stopWs();
          stopWs = null;
        }
      };

      const checkPaymentPoll = async () => {
        if (
          !pollUrl ||
          !challengeId ||
          polling ||
          settled ||
          terminalError ||
          submitting ||
          awaitingWebNano ||
          sentProof
        ) {
          return;
        }
        polling = true;
        try {
          const res = await baseFetch(pollUrl, {
            method: "GET",
            headers: { "X-Nano402-Challenge": challengeId },
          });
          if (!res.ok) return;
          const data = (await res.json()) as { found?: unknown; hash?: unknown };
          if (
            data.found === true &&
            typeof data.hash === "string" &&
            isValidBlockHash(data.hash) &&
            !settled &&
            !terminalError &&
            !submitting &&
            !awaitingWebNano &&
            !sentProof
          ) {
            const hash = data.hash.trim().toUpperCase();
            if (rejectedHashes.has(hash)) return;
            hashInput.value = hash;
            void submitProof({ hash });
          }
        } catch {
          // Ignore transient poll errors; next tick or visibilitychange will retry
        } finally {
          polling = false;
        }
      };

      const onVisibilityChange = () => {
        if (
          typeof document !== "undefined" &&
          document.visibilityState === "visible"
        ) {
          void checkPaymentPoll();
        }
      };

      const detachWebWalletListener = () => {
        if (onWebWalletMessage && typeof window !== "undefined") {
          window.removeEventListener("message", onWebWalletMessage);
          onWebWalletMessage = null;
        }
        if (popupCloseTimer !== null) {
          clearInterval(popupCloseTimer);
          popupCloseTimer = null;
        }
        activeWebWalletReqId = null;
        webWalletPopup = null;
      };

      const cleanup = () => {
        stopListening();
        detachWebWalletListener();
        if (countdownTimer !== null) {
          clearInterval(countdownTimer);
          countdownTimer = null;
        }
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        document.removeEventListener("keydown", onKeyDown);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        modal.remove();
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const submitProof = async (proof: {
        hash?: string;
        block?: NanoSignedStateBlock;
      }) => {
        if (settled || terminalError || submitting || awaitingWebNano) return;
        const hash = proof.hash?.trim().toUpperCase();
        if (!hash || !isValidBlockHash(hash)) {
          errorEl.textContent = "Please enter a valid 64-character hex block hash.";
          return;
        }

        // Preserve signed block if manual retry matches the already-sent WebNano proof.
        const block =
          proof.block ?? (sentProof?.hash === hash ? sentProof.block : undefined);

        submitting = true;
        errorEl.textContent = "";
        verifyBtn.disabled = true;
        if (webNanoBtn) webNanoBtn.disabled = true;
        if (webWalletBtn) webWalletBtn.disabled = true;
        statusEl.textContent = "Verifying confirmed payment on Nano ledger...";

        try {
          const retryRes = await trySubmitProof({ hash, block });

          if (retryRes.ok) {
            settled = true;
            cleanup();
            resolve(retryRes);
            return;
          }

          let message = `Verification failed (HTTP ${retryRes.status})`;
          let errCode: string | undefined;
          try {
            const errBody = (await retryRes.clone().json()) as {
              error?: string;
              code?: string;
            };
            if (errBody.error) message = errBody.error;
            errCode = errBody.code;
          } catch {
            // Keep fallback message
          }

          errorEl.textContent = message;

          if (errCode && REJECTED_HASH_CODES.has(errCode)) {
            rejectedHashes.add(hash);
          }

          if (errCode && TERMINAL_ERROR_CODES.has(errCode)) {
            terminalError = true;
            stopListening();
            verifyBtn.disabled = true;
            if (webNanoBtn) webNanoBtn.disabled = true;
            if (webWalletBtn) webWalletBtn.disabled = true;
            statusEl.textContent = "This challenge is no longer valid. Cancel and retry.";
            return;
          }

          statusEl.textContent = idleStatusText();
        } catch (err) {
          errorEl.textContent =
            err instanceof Error ? err.message : "Network error while verifying";
          statusEl.textContent = idleStatusText();
        } finally {
          submitting = false;
          if (!settled && !terminalError && !awaitingWebNano) {
            verifyBtn.disabled = false;
            if (webNanoBtn) {
              webNanoBtn.textContent = sentProof
                ? "Retry Verification (Already Paid)"
                : "Pay with WebNano (1-Click)";
              webNanoBtn.disabled = false;
            }
            if (webWalletBtn) {
              webWalletBtn.textContent = sentProof
                ? "Retry Verification (Already Paid)"
                : "Pay with WebNano Web (Exact Raw)";
              webWalletBtn.disabled = webWalletPopup !== null && !sentProof;
            }
          }
        }
      };

      if (webNanoBtn && webNano) {
        webNanoBtn.onclick = async () => {
          if (settled || terminalError || submitting || awaitingWebNano) return;

          // CRITICAL: If payment was already sent, ONLY retry proof verification — NEVER send again!
          if (sentProof) {
            await submitProof(sentProof);
            return;
          }

          awaitingWebNano = true;
          errorEl.textContent = "";
          webNanoBtn!.disabled = true;
          verifyBtn.disabled = true;
          hashInput.disabled = true;
          statusEl.textContent = "Waiting for WebNano confirmation...";

          try {
            const sent = await webNano.send({ to: payTo, amountRaw, memo });
            if (typeof sent?.hash !== "string" || !isValidBlockHash(sent.hash)) {
              throw new Error("WebNano returned an invalid block hash");
            }
            sentProof = {
              hash: sent.hash.trim().toUpperCase(),
              block: sent.block,
            };
            hashInput.value = sentProof.hash;
            webNanoBtn!.textContent = "Retry Verification (Already Paid)";
            awaitingWebNano = false;
            hashInput.disabled = false;
            await submitProof(sentProof);
          } catch (err) {
            awaitingWebNano = false;
            hashInput.disabled = false;
            if (expiredWhileAwaiting && !sentProof) {
              fail(new Error("Payment challenge expired"));
              return;
            }
            errorEl.textContent =
              err instanceof Error ? err.message : "WebNano payment cancelled";
            statusEl.textContent = idleStatusText();
            if (!settled && !terminalError) {
              webNanoBtn!.disabled = false;
              verifyBtn.disabled = false;
            }
          }
        };
      }

      if (webWalletBtn && webWalletTarget) {
        webWalletBtn.onclick = () => {
          if (settled || terminalError || submitting || awaitingWebNano) return;

          // If payment was already broadcast, ONLY retry verification — NEVER open wallet again!
          if (sentProof) {
            void submitProof(sentProof);
            return;
          }

          detachWebWalletListener();
          const reqId = randomReqId();
          activeWebWalletReqId = reqId;
          errorEl.textContent = "";

          onWebWalletMessage = (evt: MessageEvent) => {
            if (settled || terminalError) return;
            if (evt.origin !== webWalletTarget.origin) return;
            if (!webWalletPopup || evt.source !== webWalletPopup) {
              return;
            }
            const data = evt.data as
              | {
                  type?: string;
                  reqId?: string;
                  ok?: boolean;
                  hash?: string;
                  block?: NanoSignedStateBlock;
                  error?: string;
                }
              | null;
            if (
              !data ||
              data.type !== "webnano-pay-result" ||
              data.reqId !== activeWebWalletReqId
            ) {
              return;
            }

            detachWebWalletListener();

            if (data.ok === true && typeof data.hash === "string" && isValidBlockHash(data.hash)) {
              sentProof = {
                hash: data.hash.trim().toUpperCase(),
                block: data.block,
              };
              hashInput.value = sentProof.hash;
              webWalletBtn!.textContent = "Retry Verification (Already Paid)";
              webWalletBtn!.disabled = false;
              void submitProof(sentProof);
              return;
            }

            errorEl.textContent = data.error || "WebNano Web payment cancelled";
            statusEl.textContent = idleStatusText();
            if (!settled && !terminalError && !submitting) {
              webWalletBtn!.disabled = false;
            }
          };

          window.addEventListener("message", onWebWalletMessage);

          const params = new URLSearchParams({
            action: "pay",
            to: payTo,
            amountRaw,
            memo,
            origin: window.location.origin,
            reqId,
          });
          const payUrl = `${webWalletTarget.base}/?${params.toString()}`;
          const popup = window.open(payUrl, "webnano_pay", "width=440,height=720");
          if (!popup) {
            detachWebWalletListener();
            errorEl.textContent =
              "Popup blocked. Allow popups or scan the QR code with WebNano Mobile.";
            return;
          }

          // Keep WS matching, polling, and manual hash input active while popup is open
          // so mobile browsers without window.opener still auto-detect immediately.
          // Only disable webWalletBtn to prevent opening a second popup.
          webWalletPopup = popup;
          webWalletBtn!.disabled = true;
          statusEl.textContent = "Waiting for WebNano Web approval (auto-detect still active)...";

          popupCloseTimer = setInterval(() => {
            if (!webWalletPopup) return;
            let isClosed = false;
            try {
              isClosed = webWalletPopup.closed === true;
            } catch {
              isClosed = false;
            }
            if (isClosed) {
              detachWebWalletListener();
              if (!settled && !terminalError && !submitting && !sentProof) {
                webWalletBtn!.disabled = false;
                statusEl.textContent = idleStatusText();
                void checkPaymentPoll();
              }
            }
          }, 500);
        };
      }

      form.onsubmit = (e) => {
        e.preventDefault();
        void submitProof({ hash: hashInput.value });
      };

      cancelBtn.onclick = () => {
        fail(new Error("Payment cancelled by user"));
      };

      document.addEventListener("keydown", onKeyDown);

      const updateCountdown = () => {
        const remaining = Math.max(
          0,
          Math.floor(expiresAt - Date.now() / 1000)
        );
        const mins = Math.floor(remaining / 60);
        const secs = remaining % 60;
        timerEl.textContent = `Challenge expires in ${mins}:${secs.toString().padStart(2, "0")}`;
        if (remaining <= 0) {
          // Defer closing while WebNano send() is in flight so a confirmed payment proof isn't silently dropped.
          if (awaitingWebNano || sentProof) {
            expiredWhileAwaiting = true;
            return;
          }
          fail(new Error("Payment challenge expired"));
        }
      };

      updateCountdown();
      if (settled) return;

      countdownTimer = setInterval(updateCountdown, 1000);

      if (pollUrl && !terminalError && !sentProof) {
        pollTimer = setInterval(() => {
          void checkPaymentPoll();
        }, 3000);
        document.addEventListener("visibilitychange", onVisibilityChange);
      }

      if (wsUrl && !terminalError && !sentProof) {
        stopWs = watchAccountConfirmations(
          wsUrl,
          payTo,
          (hash, confirmedAmount) => {
            const matchesAmount = exactAmount
              ? confirmedAmount === amountBigInt
              : confirmedAmount >= amountBigInt;
            if (matchesAmount && !awaitingWebNano && !sentProof && !rejectedHashes.has(hash)) {
              hashInput.value = hash;
              void submitProof({ hash });
            }
          },
          {
            onlySend: true,
            matchDestination: true,
            onStateChange: (state) => {
              if (submitting || awaitingWebNano || settled || terminalError) return;
              if (state === "open") {
                statusEl.textContent = "Listening live for your Nano confirmation...";
              } else if (state === "connecting") {
                statusEl.textContent = "Connecting to live confirmation feed...";
              } else {
                statusEl.textContent =
                  "Live feed disconnected — retrying (or paste block hash below).";
              }
            },
          }
        );
      }
    });
  };
}

if (typeof window !== "undefined") {
  (
    window as unknown as {
      nano402Fetch?: ReturnType<typeof createNano402BrowserFetch>;
    }
  ).nano402Fetch = createNano402BrowserFetch();
}
