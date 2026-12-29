import { isValidBlockHash, normalizeNanoAddress } from "./x402";

export interface NanoConfirmationEvent {
  hash: string;
  amountRaw: bigint;
  account?: string;
  destination?: string;
  subtype?: string;
}

export interface WatchAccountOptions {
  /** Only trigger for send blocks (defaults to true; fails closed if subtype missing). */
  onlySend?: boolean;
  /** Only trigger when destination matches the watched account (defaults to true; fails closed if missing). */
  matchDestination?: boolean;
  /** Interval for keepalive pings in ms (set <= 0 to disable; defaults to 30000). */
  pingIntervalMs?: number;
  /** Maximum reconnect backoff delay in ms (defaults to 15000). */
  maxRetryDelayMs?: number;
  /** Custom WebSocket constructor (useful for tests or non-browser runtimes). */
  WebSocketImpl?: typeof WebSocket;
  onError?: (err: unknown) => void;
  onStateChange?: (state: "connecting" | "open" | "closed") => void;
}

const UNSIGNED_INT_RE = /^\d+$/;

export function watchAccountConfirmations(
  wsUrl: string,
  account: string,
  onConfirmed: (
    hash: string,
    amountRaw: bigint,
    event: NanoConfirmationEvent
  ) => void,
  options: WatchAccountOptions = {}
): () => void {
  const onlySend = options.onlySend ?? true;
  const matchDestination = options.matchDestination ?? true;
  const pingIntervalMs = options.pingIntervalMs ?? 30_000;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 15_000;
  const WS = options.WebSocketImpl ?? WebSocket;
  const normalizedAccount = normalizeNanoAddress(account);

  let ws: WebSocket | null = null;
  let retries = 0;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const clearPingTimer = () => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = () => {
    clearReconnectTimer();
    const delay = Math.min(1000 * 2 ** retries++, maxRetryDelayMs);
    reconnectTimer = setTimeout(connect, delay);
  };

  const connect = () => {
    if (closed) return;
    options.onStateChange?.("connecting");

    let socket: WebSocket;
    try {
      socket = new WS(wsUrl);
      ws = socket;
    } catch (err) {
      options.onError?.(err);
      scheduleReconnect();
      return;
    }

    socket.onopen = () => {
      if (closed) return;
      retries = 0;
      options.onStateChange?.("open");
      try {
        socket.send(
          JSON.stringify({
            action: "subscribe",
            topic: "confirmation",
            options: {
              accounts: [normalizedAccount],
              include_block: "true",
            },
          })
        );
      } catch (err) {
        if (closed) return;
        options.onError?.(err);
        return;
      }

      clearPingTimer();
      if (pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          if (ws === socket && socket.readyState === 1) {
            try {
              socket.send(JSON.stringify({ action: "ping" }));
            } catch (err) {
              options.onError?.(err);
            }
          }
        }, pingIntervalMs);
      }
    };

    socket.onmessage = async (evt) => {
      if (closed) return;
      let msg: {
        topic?: string;
        message?: {
          hash?: string;
          amount?: string;
          account?: string;
          subtype?: string;
          block?: {
            account?: string;
            subtype?: string;
            link_as_account?: string;
          };
        };
      };

      try {
        let rawText: string;
        if (typeof evt.data === "string") {
          rawText = evt.data;
        } else if (typeof Blob !== "undefined" && evt.data instanceof Blob) {
          rawText = await evt.data.text();
          if (closed) return;
        } else if (evt.data instanceof ArrayBuffer) {
          rawText = new TextDecoder().decode(evt.data);
        } else if (ArrayBuffer.isView(evt.data)) {
          rawText = new TextDecoder().decode(evt.data);
        } else {
          rawText = String(evt.data);
        }
        msg = JSON.parse(rawText);
      } catch (err) {
        if (closed) return;
        options.onError?.(err);
        return;
      }

      if (
        !msg ||
        typeof msg !== "object" ||
        msg.topic !== "confirmation" ||
        !msg.message ||
        typeof msg.message !== "object"
      ) {
        return;
      }

      const { hash, amount } = msg.message;
      if (typeof hash !== "string" || !isValidBlockHash(hash)) return;
      if (typeof amount !== "string" || !UNSIGNED_INT_RE.test(amount)) return;

      const block = msg.message.block ?? {};
      const subtype = block.subtype ?? msg.message.subtype;
      const destination = block.link_as_account;
      const sender = block.account ?? msg.message.account;

      // Fail closed when required block metadata is missing.
      if (onlySend && subtype !== "send") {
        return;
      }

      if (
        matchDestination &&
        (!destination ||
          normalizeNanoAddress(destination) !== normalizedAccount)
      ) {
        return;
      }

      const normalizedHash = hash.toUpperCase();
      const amountRaw = BigInt(amount);

      onConfirmed(normalizedHash, amountRaw, {
        hash: normalizedHash,
        amountRaw,
        account: sender ? normalizeNanoAddress(sender) : undefined,
        destination: destination ? normalizeNanoAddress(destination) : undefined,
        subtype,
      });
    };

    socket.onerror = (err) => {
      if (closed) return;
      options.onError?.(err);
    };

    socket.onclose = () => {
      clearPingTimer();
      options.onStateChange?.("closed");
      if (closed) return;
      scheduleReconnect();
    };
  };

  connect();

  return () => {
    closed = true;
    clearPingTimer();
    clearReconnectTimer();
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // Ignore close errors during teardown
      }
      ws = null;
    }
  };
}
