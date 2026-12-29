import { describe, it, expect, vi, afterEach } from "vitest";
import { watchAccountConfirmations } from "../src/ws-listener";
import { MERCHANT, MERCHANT_XRB, OTHER } from "./fixtures";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: unknown }) => unknown) | null = null;
  onerror: ((evt: unknown) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }

  simulateOpen() {
    this.readyState = 1;
    this.onopen?.();
  }

  simulateMessage(data: unknown) {
    return this.onmessage?.({ data });
  }
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.useRealTimers();
});

describe("watchAccountConfirmations", () => {
  it("subscribes with include_block, fails closed on missing metadata, pings, reconnects, and detaches on stop", () => {
    vi.useFakeTimers();
    const events: Array<{ hash: string; amount: bigint }> = [];
    const errors: unknown[] = [];
    const states: string[] = [];

    const stop = watchAccountConfirmations(
      "wss://example.com/ws",
      MERCHANT_XRB,
      (hash, amountRaw) => {
        events.push({ hash, amount: amountRaw });
      },
      {
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        pingIntervalMs: 5000,
        maxRetryDelayMs: 4000,
        onError: (e) => errors.push(e),
        onStateChange: (s) => states.push(s),
      }
    );

    const ws1 = FakeWebSocket.instances[0];
    ws1.simulateOpen();

    expect(JSON.parse(ws1.sent[0])).toEqual({
      action: "subscribe",
      topic: "confirmation",
      options: { accounts: [MERCHANT], include_block: "true" },
    });
    expect(states).toEqual(["connecting", "open"]);

    // Keepalive ping sent on interval
    vi.advanceTimersByTime(5000);
    expect(JSON.parse(ws1.sent[1])).toEqual({ action: "ping" });

    // Malformed JSON and JSON null tolerated
    ws1.simulateMessage("{bad");
    ws1.simulateMessage("null");
    expect(errors).toHaveLength(1);

    // Invalid hash ignored
    ws1.simulateMessage(
      JSON.stringify({
        topic: "confirmation",
        message: {
          hash: "short",
          amount: "100",
          block: { subtype: "send", link_as_account: MERCHANT },
        },
      })
    );

    // Missing subtype FAILS CLOSED (ignored)
    ws1.simulateMessage(
      JSON.stringify({
        topic: "confirmation",
        message: {
          hash: "a".repeat(64),
          amount: "100",
          block: { link_as_account: MERCHANT },
        },
      })
    );

    // Missing destination FAILS CLOSED (ignored)
    ws1.simulateMessage(
      JSON.stringify({
        topic: "confirmation",
        message: {
          hash: "b".repeat(64),
          amount: "100",
          block: { subtype: "send" },
        },
      })
    );

    // Send to another account ignored
    ws1.simulateMessage(
      JSON.stringify({
        topic: "confirmation",
        message: {
          hash: "c".repeat(64),
          amount: "100",
          block: { subtype: "send", link_as_account: OTHER },
        },
      })
    );

    // Matching incoming send block (with xrb_ normalized destination) fires callback
    ws1.simulateMessage(
      JSON.stringify({
        topic: "confirmation",
        message: {
          hash: "d".repeat(64),
          amount: "250",
          block: {
            account: OTHER,
            subtype: "send",
            link_as_account: MERCHANT_XRB,
          },
        },
      })
    );

    expect(events).toEqual([{ hash: "D".repeat(64), amount: 250n }]);

    // Backoff reconnect caps cleanly at maxRetryDelayMs
    ws1.close();
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Detaches handlers and prevents reconnect on stop()
    const ws2 = FakeWebSocket.instances[1];
    stop();
    expect(ws2.onopen).toBeNull();
    expect(ws2.onmessage).toBeNull();
    expect(ws2.onclose).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("decodes binary Blob and ArrayBuffer confirmation frames (e.g. wss://ws.nano.to)", async () => {
    const events: Array<{ hash: string; amount: bigint }> = [];
    const stop = watchAccountConfirmations(
      "wss://ws.nano.to",
      MERCHANT,
      (hash, amountRaw) => {
        events.push({ hash, amount: amountRaw });
      },
      {
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        pingIntervalMs: 0,
      }
    );

    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen();

    const makeFrame = (hashChar: string, amount: string) =>
      JSON.stringify({
        topic: "confirmation",
        message: {
          hash: hashChar.repeat(64),
          amount,
          block: {
            account: OTHER,
            subtype: "send",
            link_as_account: MERCHANT,
          },
        },
      });

    // Blob frame (matches wss://ws.nano.to)
    await ws.simulateMessage(
      new Blob([makeFrame("e", "123")], { type: "application/json" })
    );

    // ArrayBuffer frame
    const encoded = new TextEncoder().encode(makeFrame("f", "456"));
    await ws.simulateMessage(encoded.buffer);

    // Typed array view frame
    await ws.simulateMessage(new TextEncoder().encode(makeFrame("1", "789")));

    expect(events).toEqual([
      { hash: "E".repeat(64), amount: 123n },
      { hash: "F".repeat(64), amount: 456n },
      { hash: "1".repeat(64), amount: 789n },
    ]);

    stop();

    // Closing while a Blob frame is decoding must not trigger onConfirmed
    const lateEvents: string[] = [];
    const stop2 = watchAccountConfirmations(
      "wss://ws.nano.to",
      MERCHANT,
      (hash) => {
        lateEvents.push(hash);
      },
      {
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        pingIntervalMs: 0,
      }
    );
    const ws2 = FakeWebSocket.instances[1];
    ws2.simulateOpen();
    const pending = ws2.simulateMessage(new Blob([makeFrame("2", "111")]));
    stop2();
    await pending;
    expect(lateEvents).toEqual([]);

    // Rejecting Blob.text() after stop() must NOT invoke onError
    const lateErrors: unknown[] = [];
    const stop3 = watchAccountConfirmations(
      "wss://ws.nano.to",
      MERCHANT,
      () => {},
      {
        WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
        pingIntervalMs: 0,
        onError: (e) => lateErrors.push(e),
      }
    );
    const ws3 = FakeWebSocket.instances[2];
    ws3.simulateOpen();
    const badBlob = new Blob(["ok"]);
    Object.defineProperty(badBlob, "text", {
      value: () => Promise.reject(new Error("blob read failed")),
    });
    const pendingErr = ws3.simulateMessage(badBlob);
    stop3();
    await pendingErr;
    expect(lateErrors).toEqual([]);
  });
});
