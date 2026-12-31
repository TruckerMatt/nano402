import { describe, it, expect, vi } from "vitest";
import { HttpNanoRpcClient } from "../src/rpc";
import { makeValidBlock } from "./fixtures";

describe("HttpNanoRpcClient", () => {
  it("strips non-canonical extra fields when sending process() and forwards custom headers", async () => {
    const { block, hash } = makeValidBlock();
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ hash }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new HttpNanoRpcClient("https://rpc.example.test", {
      fetchImpl: fetchMock,
      headers: { "X-Api-Key": "secret" },
    });

    const untrustedBlock = {
      ...block,
      extraInjectedField: "should-be-stripped",
    };

    const res = await client.process(untrustedBlock);
    expect(res).toEqual({ hash });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://rpc.example.test");
    expect((init?.headers as Record<string, string>)["X-Api-Key"]).toBe("secret");
    const parsedBody = JSON.parse(String(init?.body)) as {
      action: string;
      json_block: string;
      subtype: string;
      block: Record<string, unknown>;
    };
    expect(parsedBody.action).toBe("process");
    expect(parsedBody.json_block).toBe("true");
    expect(parsedBody.subtype).toBe("send");
    expect(Object.keys(parsedBody.block).sort()).toEqual([
      "account",
      "balance",
      "link",
      "previous",
      "representative",
      "signature",
      "type",
      "work",
    ]);
    expect("extraInjectedField" in parsedBody.block).toBe(false);
    expect("link_as_account" in parsedBody.block).toBe(false);
  });

  it("uppercases hash in blockInfo() request", async () => {
    const hashLower = "ab".repeat(32);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ confirmed: "true" }), { status: 200 })
    );
    const client = new HttpNanoRpcClient("https://rpc.example.test", {
      fetchImpl: fetchMock,
    });
    await client.blockInfo(hashLower);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
      hash: string;
    };
    expect(body.hash).toBe(hashLower.toUpperCase());
  });

  it("handles HTTP 500 JSON errors, invalid HTML JSON, and non-object JSON gracefully", async () => {
    const errClient = new HttpNanoRpcClient("https://rpc.example.test", {
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: "Node overloaded" }), {
          status: 500,
        }),
    });
    expect(await errClient.blockInfo("A".repeat(64))).toEqual({
      error: "Node overloaded",
    });

    const htmlClient = new HttpNanoRpcClient("https://rpc.example.test", {
      fetchImpl: async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    });
    const htmlRes = await htmlClient.blockInfo("A".repeat(64));
    expect(htmlRes.error).toMatch(/invalid JSON/i);

    const arrayClient = new HttpNanoRpcClient("https://rpc.example.test", {
      fetchImpl: async () => new Response("[]", { status: 200 }),
    });
    const arrayRes = await arrayClient.blockInfo("A".repeat(64));
    expect(arrayRes.error).toMatch(/non-object/i);
  });

  it("handles AbortError timeouts cleanly", async () => {
    const timeoutClient = new HttpNanoRpcClient("https://rpc.example.test", {
      timeoutMs: 15,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });

    const res = await timeoutClient.blockInfo("A".repeat(64));
    expect(res.error).toMatch(/timed out/i);
  });

  it("never binds global fetch to the HttpNanoRpcClient instance (workerd Illegal invocation)", async () => {
    const origFetch = globalThis.fetch;
    let capturedThis: unknown = "unset";
    globalThis.fetch = function (this: unknown) {
      capturedThis = this;
      return Promise.resolve(
        new Response(JSON.stringify({ confirmed: "true" }), { status: 200 })
      );
    } as typeof fetch;

    try {
      const client = new HttpNanoRpcClient("https://rpc.example.test");
      const res = await client.blockInfo("A".repeat(64));
      expect(res.confirmed).toBe("true");
      expect(capturedThis).not.toBe(client);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("falls back across comma-separated RPC URLs on HTTP 429 or network error", async () => {
    const called: string[] = [];
    const client = new HttpNanoRpcClient(
      "https://rpc1.example.test, https://rpc2.example.test, https://rpc3.example.test",
      {
        minAgreement: 1,
        fetchImpl: async (url) => {
          const u = String(url);
          called.push(u);
          if (u.includes("rpc1")) {
            return new Response(JSON.stringify({ error: "Rate limited" }), {
              status: 429,
            });
          }
          if (u.includes("rpc2")) {
            throw new Error("Connection reset");
          }
          return new Response(JSON.stringify({ confirmed: "true" }), {
            status: 200,
          });
        },
      }
    );

    const res = await client.blockInfo("A".repeat(64));
    expect(res.confirmed).toBe("true");
    expect(called).toEqual([
      "https://rpc1.example.test",
      "https://rpc2.example.test",
      "https://rpc3.example.test",
    ]);
  });

  it("fails over on HTTP 403 and retriable HTTP 200 errors, but preserves deterministic Old block", async () => {
    const called: string[] = [];
    const client = new HttpNanoRpcClient(
      "https://rpc1.example.test, https://rpc2.example.test, https://rpc3.example.test",
      {
        minAgreement: 1,
        fetchImpl: async (url) => {
          const u = String(url);
          called.push(u);
          if (u.includes("rpc1")) {
            return new Response(JSON.stringify({ error: "Forbidden" }), {
              status: 403,
            });
          }
          if (u.includes("rpc2")) {
            return new Response(JSON.stringify({ error: "Block not found" }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ confirmed: "true" }), {
            status: 200,
          });
        },
      }
    );
    expect((await client.blockInfo("A".repeat(64))).confirmed).toBe("true");
    expect(called).toEqual([
      "https://rpc1.example.test",
      "https://rpc2.example.test",
      "https://rpc3.example.test",
    ]);

    // "Old block" on process() is the answer, but as one node can be wrong, all get the block
    const procCalled: string[] = [];
    const { block } = makeValidBlock();
    const procClient = new HttpNanoRpcClient(
      "https://rpc1.example.test, https://rpc2.example.test",
      {
        fetchImpl: async (url) => {
          procCalled.push(String(url));
          return new Response(JSON.stringify({ error: "Old block" }), {
            status: 200,
          });
        },
      }
    );
    expect(await procClient.process(block)).toEqual({ error: "Old block" });
    expect(procCalled).toEqual(["https://rpc1.example.test", "https://rpc2.example.test"]);
  });
});
