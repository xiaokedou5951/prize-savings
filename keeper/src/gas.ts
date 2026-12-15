import { TransactionReceiptNotFoundError, type Hex, type TransactionReceipt } from "viem";
import { withRetry } from "./retry.js";
import { warn } from "./logger.js";
import type { Clients } from "./clients.js";

/**
 * Gas bump：写交易卡在 mempool 未确认时，用**同一 nonce** 提高费率重发（replacement tx），
 * 避免超时后用新 nonce 重发导致的 nonce 乱序 / 重复交易浪费 gas。
 *
 * 关键正确性：
 *  - nonce 只在入口用 `blockTag:"pending"` 捕获一次，bump 全程复用。
 *  - 每次重发前先确认旧 hash 未在等待期间被确认（竞争窗口守卫）。
 *  - 发送阶段的 `nonce too low` 视为「已确认」→ 去取 receipt，而非当失败；
 *    `replacement transaction underpriced` 视为「提费不足」→ 同 attempt 内强制抬升费率下限重发（有界）。
 *  - 确定性错误不被 withRetry 当 RPC 抖动重试（通过 shouldRetry 谓词）。
 *  - 仅被非 dry-run 路径调用（draw.ts / liquidation.ts 已在 dry-run 分支 return）。
 */

type WalletWriteParams = Parameters<Clients["walletClient"]["writeContract"]>[0];

export interface GasBumpConfig {
  gasBumpMultiplier: number;
  gasBumpMaxAttempts: number;
  gasBumpPerAttemptTimeoutMs: number;
}

export interface BumpReceipt {
  receipt: TransactionReceipt;
  hash: Hex;
}

const POLLING_INTERVAL_MS = 3_000;
// nonce-too-low 后给 receipt 传播的等待窗口
const NONCE_TOO_LOW_RECEIPT_WAIT_MS = 15_000;
// 同一 attempt 内 underpriced 的最大强制抬升重试次数（防无限循环）
const MAX_UNDERPRICED_RETRIES = 3;
// replacement tx 费率必须 ≥ 原费率的 110%（geth 默认）
const REPLACEMENT_FLOOR_NUM = 110n;
const REPLACEMENT_FLOOR_DEN = 100n;
// bigint 费率乘法的 permille 缩放（mult 是 number，如 1.5 → 1500‰），保持整数精确
const MULT_SCALE = 1000n;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Eip1559Fees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

function isNonceTooLow(err: unknown): boolean {
  return err instanceof Error && /nonce too low/i.test(err.message);
}

function isReplacementUnderpriced(err: unknown): boolean {
  return err instanceof Error && /replacement transaction underpriced/i.test(err.message);
}

/** number 倍率转 permille bigint（1.5 → 1500），用于精确 bigint 乘法。 */
function permille(mult: number): bigint {
  return BigInt(Math.round(mult * 1000));
}

/**
 * 计算 bumped 费率，保证单调递增（≥ 上次的 110%，满足 replacement 规则）。
 * lastFees 为 null 表示首次 bump：直接用重估值 * mult。
 */
function bumpFees(reEstimate: Eip1559Fees, lastFees: Eip1559Fees | null, mult: number): Eip1559Fees {
  const m = permille(mult);
  const apply = (v: bigint, last: bigint | null): bigint => {
    const scaled = (v * m) / MULT_SCALE;
    if (last === null) return scaled;
    const minBump = (last * REPLACEMENT_FLOOR_NUM) / REPLACEMENT_FLOOR_DEN;
    return scaled > minBump ? scaled : minBump;
  };
  return {
    maxFeePerGas: apply(reEstimate.maxFeePerGas, lastFees?.maxFeePerGas ?? null),
    maxPriorityFeePerGas: apply(reEstimate.maxPriorityFeePerGas, lastFees?.maxPriorityFeePerGas ?? null),
  };
}

async function estimateEip1559Fees(publicClient: Clients["publicClient"]): Promise<Eip1559Fees> {
  const fees = await publicClient.estimateFeesPerGas();
  if (fees.maxPriorityFeePerGas == null || fees.maxFeePerGas == null) {
    throw new Error("chain does not support EIP-1559 fee estimation (gas bump requires maxPriorityFeePerGas)");
  }
  return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
}

/**
 * 一次性轮询所有 hash 的 receipt（不 sleep）。任一确认即返回；未确认 / 已被取代 prune 则跳过。
 * 用于每次重发前的竞争窗口守卫。
 */
async function findConfirmedReceipt(
  publicClient: Clients["publicClient"],
  hashes: Hex[],
): Promise<TransactionReceipt | null> {
  for (const hash of hashes) {
    try {
      const r = await publicClient.getTransactionReceipt({ hash });
      if (r) return r;
    } catch (err) {
      if (err instanceof TransactionReceiptNotFoundError) continue; // 未确认或已被同 nonce 新交易取代
      throw err; // 其他 RPC 错误上抛
    }
  }
  return null;
}

/** 在 timeoutMs 内轮询所有 hash，任一确认即返回；超时返回 null。 */
async function raceAnyReceipt(
  publicClient: Clients["publicClient"],
  hashes: Hex[],
  timeoutMs: number,
): Promise<TransactionReceipt | null> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await findConfirmedReceipt(publicClient, hashes);
    if (r) return r;
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining <= 0) break;
    await sleep(Math.min(POLLING_INTERVAL_MS, remaining));
  }
  return null;
}

export async function sendContractTxWithBump(
  clients: Clients,
  params: WalletWriteParams,
  cfg: GasBumpConfig,
): Promise<BumpReceipt> {
  const { publicClient, walletClient, keeperAddress } = clients;

  // nonce 只捕获一次：bump 全程复用同一 nonce（replacement tx 语义）。
  // 用 blockTag:"pending" 含 mempool 中自己刚发的 tx；若 RPC 不支持 pending（回退 latest），
  // nonce-too-low 分支会自愈（多一次往返），不会错误重发。
  const nonce = await withRetry(() =>
    publicClient.getTransactionCount({ address: keeperAddress, blockTag: "pending" }),
  );

  const hashes: Hex[] = [];
  let lastFees: Eip1559Fees | null = null;

  for (let attempt = 0; attempt < cfg.gasBumpMaxAttempts; attempt++) {
    // —— 竞争窗口守卫：重发前确认旧 hash 没有在等待期间被确认 ——
    const prior = await findConfirmedReceipt(publicClient, hashes);
    if (prior) return { receipt: prior, hash: prior.transactionHash };

    let fees: Eip1559Fees | null =
      attempt === 0 ? null : bumpFees(await estimateEip1559Fees(publicClient), lastFees, cfg.gasBumpMultiplier);

    // —— 发送（underpriced 时同 attempt 内强制抬升费率下限重发，有界防死循环）——
    let hash: Hex | undefined;
    let underpricedTries = 0;
    while (true) {
      try {
        // 展开 params 并注入 nonce / 可选费率。WalletWriteParams 是 Parameters<writeContract>[0] 的联合类型，
        // 展开后判别式被拓宽，这里做一次边界断言（运行时仅追加 nonce 与合法费字段，安全）。
        const writeArgs = { ...params, nonce, ...fees } as WalletWriteParams;
        hash = await withRetry(
          () => walletClient.writeContract(writeArgs),
          { shouldRetry: (err) => !isNonceTooLow(err) && !isReplacementUnderpriced(err) },
        );
        break;
      } catch (err) {
        if (isNonceTooLow(err)) {
          // nonce 已被消耗 → 我们某个 hash（或同 nonce 的替换交易）已上链
          const r = await findConfirmedReceipt(publicClient, hashes);
          if (r) return { receipt: r, hash: r.transactionHash };
          const r2 = await raceAnyReceipt(publicClient, hashes, NONCE_TOO_LOW_RECEIPT_WAIT_MS);
          if (r2) return { receipt: r2, hash: r2.transactionHash };
          throw new Error(
            `nonce ${nonce} consumed by a tx not in [${hashes.join(", ")}]; ` +
              `aborting (single-keeper invariant violated)`,
          );
        }
        if (isReplacementUnderpriced(err) && fees && underpricedTries < MAX_UNDERPRICED_RETRIES) {
          underpricedTries++;
          fees = bumpFees(fees, lastFees, cfg.gasBumpMultiplier);
          lastFees = fees;
          warn(`[gas-bump] replacement underpriced, raising fee floor (nonce=${nonce}, retry=${underpricedTries})`);
          continue;
        }
        throw err; // 其余错误上抛，由 runGuarded 捕获（不杀死循环）
      }
    }

    hashes.push(hash);
    lastFees = fees;
    const receipt = await raceAnyReceipt(publicClient, hashes, cfg.gasBumpPerAttemptTimeoutMs);
    if (receipt) return { receipt, hash: receipt.transactionHash };
    warn(
      `[gas-bump] attempt ${attempt + 1}/${cfg.gasBumpMaxAttempts} unconfirmed after ` +
        `${cfg.gasBumpPerAttemptTimeoutMs}ms; bumping (nonce=${nonce}, submitted=${hashes.length})`,
    );
  }

  throw new Error(
    `tx unconfirmed after ${cfg.gasBumpMaxAttempts} bump attempts ` +
      `(nonce=${nonce}, hashes=${hashes.join(", ")})`,
  );
}
