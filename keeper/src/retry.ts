import { warn } from "./logger.js";

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 指数退避重试。用于 RPC 抖动导致的临时失败（readContract / writeContract 提交）。
 * 注意：waitForTransactionReceipt 不走这里——它用单次 timeout，超时由上层捕获释放 in-flight 锁。
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 1_000;
  const maxDelayMs = opts.maxDelayMs ?? 30_000;

  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts - 1) break;
      const delay = Math.min(baseDelayMs * 2 ** i, maxDelayMs);
      warn(`[retry] attempt ${i + 1}/${attempts} failed, retrying in ${delay}ms:`, err);
      await sleep(delay);
    }
  }
  throw lastErr;
}
