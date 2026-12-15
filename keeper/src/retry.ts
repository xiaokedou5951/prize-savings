import { warn } from "./logger.js";

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /**
   * 若提供且返回 false，立即抛出错误不再重试。
   * 用于确定性错误（nonce too low / replacement underpriced）——重试它们无益，应由上层控制流处置。
   * 默认重试所有错误（保持现有调用方行为不变）。
   */
  shouldRetry?: (err: unknown) => boolean;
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
  const shouldRetry = opts.shouldRetry ?? (() => true);

  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!shouldRetry(err)) break; // 确定性错误：不重试，立即抛出
      if (i === attempts - 1) break;
      const delay = Math.min(baseDelayMs * 2 ** i, maxDelayMs);
      warn(`[retry] attempt ${i + 1}/${attempts} failed, retrying in ${delay}ms:`, err);
      await sleep(delay);
    }
  }
  throw lastErr;
}
