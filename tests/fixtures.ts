import { computeStateBlockHash, publicKeyToNanoAddress } from "../src/blake2b";
import { Nano402Ledger } from "../src/ledger-do";
import type {
  MockBlockRecord,
  MockNanoRpcClient,
  NanoSignedStateBlock,
} from "../src/rpc";

export const MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";
export const MERCHANT_XRB = MERCHANT.replace(/^nano_/, "xrb_");
export const GENESIS_BURN =
  "nano_1111111111111111111111111111111111111111111111111111hifc8npp";
export const PAYER = publicKeyToNanoAddress("11".repeat(32));
export const REP = publicKeyToNanoAddress("22".repeat(32));
export const OTHER = publicKeyToNanoAddress("33".repeat(32));

export function makeValidBlock(
  overrides: Partial<NanoSignedStateBlock> = {}
): { block: NanoSignedStateBlock; hash: string } {
  const block: NanoSignedStateBlock = {
    type: "state",
    account: PAYER,
    previous: "0".repeat(64),
    representative: REP,
    balance: "1000000000000000000000000000",
    link: "B".repeat(64),
    link_as_account: MERCHANT,
    signature: "C".repeat(128),
    work: "D".repeat(16),
    ...overrides,
  };
  const hash = computeStateBlockHash(block);
  if (!hash) {
    throw new Error("Failed to compute test fixture state block hash");
  }
  return { block, hash };
}

/** Registers a send of exactly `amountRaw` to MERCHANT whose hash chain proves the amount. */
export function seedPayment(
  rpc: MockNanoRpcClient,
  amountRaw: bigint | string,
  record: Partial<MockBlockRecord> = {},
  payTo = MERCHANT
): { block: NanoSignedStateBlock; hash: string } {
  return rpc.registerSend(
    { account: PAYER, representative: REP, payTo, amountRaw },
    record
  );
}

/** Answers global fetch like a Nano node backed by the mock ledger. Returns a restore function. */
export function installNodeFetch(
  rpc: MockNanoRpcClient,
  extra: (body: { action?: string; hash?: string }) => unknown = () => undefined
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      action?: string;
      hash?: string;
      block?: NanoSignedStateBlock;
    };
    if (body.action === "block_info") return Response.json(await rpc.blockInfo(body.hash!));
    if (body.action === "process") return Response.json(await rpc.process(body.block!));
    return Response.json(extra(body) ?? { error: "Unknown command" });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

/** A Durable Object namespace with one in-memory ledger per name. */
export function createFakeLedgerNamespace(): DurableObjectNamespace {
  const ledgers = new Map<string, Nano402Ledger>();
  return {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: (id: DurableObjectId) => {
      const name = id as unknown as string;
      const ledger = ledgers.get(name) ?? new Nano402Ledger(createFakeDurableObjectState().state);
      ledgers.set(name, ledger);
      return {
        fetch: (input: RequestInfo | URL, init?: RequestInit) =>
          ledger.fetch(new Request(input as string, init as RequestInit)),
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

export function createFakeDurableObjectState() {
  const store = new Map<string, unknown>();
  let alarmAt: number | null = null;
  // Simple async mutex to mirror DO transactional serialization.
  let chain: Promise<unknown> = Promise.resolve();

  const ops: {
    get: <T>(key: string) => Promise<T | undefined>;
    put: (keyOrEntries: string | Record<string, unknown>, value?: unknown) => Promise<void>;
    delete: (keyOrKeys: string | string[]) => Promise<boolean | number>;
    list: <T>(options?: {
      prefix?: string;
      limit?: number;
      startAfter?: string;
    }) => Promise<Map<string, T>>;
    getAlarm: () => Promise<number | null>;
    setAlarm: (scheduledTime: number | Date) => Promise<void>;
    transaction: <T>(fn: (txn: typeof ops) => Promise<T>) => Promise<T>;
  } = {
    async get<T>(key: string): Promise<T | undefined> {
      return store.get(key) as T | undefined;
    },
    async put(keyOrEntries: string | Record<string, unknown>, value?: unknown) {
      if (typeof keyOrEntries === "string") {
        store.set(keyOrEntries, value);
      } else {
        for (const [k, v] of Object.entries(keyOrEntries)) {
          store.set(k, v);
        }
      }
    },
    async delete(keyOrKeys: string | string[]) {
      if (typeof keyOrKeys === "string") {
        return store.delete(keyOrKeys);
      }
      let count = 0;
      for (const k of keyOrKeys) {
        if (store.delete(k)) count += 1;
      }
      return count;
    },
    async list<T>(options?: {
      prefix?: string;
      limit?: number;
      startAfter?: string;
    }): Promise<Map<string, T>> {
      const result = new Map<string, T>();
      const prefix = options?.prefix ?? "";
      // Like Cloudflare: sorted by key, honouring limit and startAfter.
      for (const k of [...store.keys()].sort()) {
        if (!k.startsWith(prefix)) continue;
        if (options?.startAfter !== undefined && k <= options.startAfter) continue;
        if (options?.limit !== undefined && result.size >= options.limit) break;
        result.set(k, store.get(k) as T);
      }
      return result;
    },
    async getAlarm(): Promise<number | null> {
      return alarmAt;
    },
    async setAlarm(scheduledTime: number | Date): Promise<void> {
      alarmAt =
        scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
    },
    async transaction<T>(fn: (txn: typeof ops) => Promise<T>): Promise<T> {
      const next = chain.then(() => fn(ops));
      chain = next.catch(() => undefined);
      return next;
    },
  };

  return {
    state: {
      storage: ops,
      blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
        return cb();
      },
    } as unknown as DurableObjectState,
    store,
    getAlarmAt: () => alarmAt,
  };
}
