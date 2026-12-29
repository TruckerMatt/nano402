import { computeStateBlockHash, publicKeyToNanoAddress } from "./blake2b";
import type {
  BlockInfoResult,
  NanoRpcClient,
  NanoSignedStateBlock,
  ProcessResult,
} from "./rpc";

/** Simulated starting balance for sandbox accounts (100 XNO in raw). */
export const SANDBOX_INITIAL_BALANCE_RAW =
  100_000000000000000000000000000000n;

const SANDBOX_MAX_BLOCKS = 256;
const SANDBOX_BLOCK_TTL_MS = 60_000;
const UNSIGNED_INT_RE = /^\d+$/;

interface SandboxBlockEntry {
  block: NanoSignedStateBlock;
  amount: string;
  timestamp: string;
  createdAtMs: number;
}

/**
 * Ephemeral, zero-mainnet-value NanoRpcClient used exclusively by /api/sandbox/*.
 * Computes real BLAKE2b-256 state block hashes and derives destination addresses from
 * the block link so the full x402 v2 verification pipeline runs identically to mainnet.
 */
export class SandboxNanoRpcClient implements NanoRpcClient {
  private readonly blocks = new Map<string, SandboxBlockEntry>();

  private prune(nowMs: number): void {
    for (const [hash, entry] of this.blocks) {
      if (nowMs - entry.createdAtMs > SANDBOX_BLOCK_TTL_MS) {
        this.blocks.delete(hash);
      }
    }
    while (this.blocks.size >= SANDBOX_MAX_BLOCKS) {
      const oldestKey = this.blocks.keys().next().value;
      if (oldestKey === undefined) break;
      this.blocks.delete(oldestKey);
    }
  }

  async process(
    block: NanoSignedStateBlock,
    _subtype: "send" = "send"
  ): Promise<ProcessResult> {
    if (!block || block.type !== "state") {
      return { error: "Invalid sandbox block: expected state block" };
    }
    if (typeof block.balance !== "string" || !UNSIGNED_INT_RE.test(block.balance)) {
      return { error: "Invalid sandbox block balance" };
    }

    const newBalance = BigInt(block.balance);
    if (newBalance >= SANDBOX_INITIAL_BALANCE_RAW) {
      return { error: "Sandbox send block balance must be below initial 100 XNO" };
    }

    const amount = SANDBOX_INITIAL_BALANCE_RAW - newBalance;
    if (amount <= 0n) {
      return { error: "Sandbox send amount must be greater than zero" };
    }

    let hash: string;
    let linkAsAccount: string;
    try {
      const computed = computeStateBlockHash(block);
      if (!computed) {
        return { error: "Failed to hash sandbox block" };
      }
      hash = computed.toUpperCase();
      linkAsAccount = publicKeyToNanoAddress(block.link);
    } catch (err) {
      return {
        error: err instanceof Error ? err.message : "Failed to hash sandbox block",
      };
    }

    const nowMs = Date.now();
    this.prune(nowMs);

    const timestamp = Math.floor(nowMs / 1000).toString();
    this.blocks.set(hash, {
      block: { ...block, link_as_account: linkAsAccount },
      amount: amount.toString(),
      timestamp,
      createdAtMs: nowMs,
    });

    return { hash };
  }

  async blockInfo(hash: string): Promise<BlockInfoResult> {
    const normalized = hash.toUpperCase();
    const entry = this.blocks.get(normalized);
    if (!entry) {
      return { error: "Sandbox block not found" };
    }

    return {
      block_account: entry.block.account,
      amount: entry.amount,
      balance: entry.block.balance,
      height: "2",
      local_timestamp: entry.timestamp,
      confirmed: "true",
      subtype: "send",
      contents: { ...entry.block },
    };
  }
}
