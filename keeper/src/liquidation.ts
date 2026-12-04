import { parseEventLogs } from "viem";
import { liquidationPairAbi, erc20Abi } from "@prize-savings/contracts";
import { withRetry } from "./retry.js";
import { log, warn } from "./logger.js";
import type { KeeperConfig } from "./config.js";
import type { Clients } from "./clients.js";

export interface LiquidationContext {
  clients: Clients;
  config: KeeperConfig;
}

// approve 给本次预估 amountIn 加 5% 余量，缓解 read→write 间价格上涨导致 approve 不足而 revert（TOCTOU）。
const APPROVE_MARGIN_NUM = 105n;
const APPROVE_MARGIN_DEN = 100n;

const RECEIPT_TIMEOUT_MS = 120_000;

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * 单次清算 tick：
 *   1. 读 LiquidationPair.liquidatableBalanceOf → 0 则短路（不打日志，避免每 15s 刷屏）。
 *   2. computeExactAmountIn 算需支付的奖币 amountIn。
 *   3. dry-run：只打印意图，不发任何交易（approve 也跳过）。
 *   4. 奖币余额不足 → warn 跳过（不崩溃）。
 *   5. allowance 不足 → approve(amountIn * 1.05) 等 receipt。
 *   6. swapExactAmountOut 等 receipt → 解析 Liquidation 事件（实际值以事件为准，合约会上钳）。
 * 单次 tick 的错误由调用方（runner）顶层 try/catch 吞掉并释放 in-flight 锁，不让循环挂掉。
 */
export async function runLiquidationTick(ctx: LiquidationContext): Promise<void> {
  const { clients, config } = ctx;
  const { publicClient, walletClient, deployment, keeperAddress } = clients;
  const pair = deployment.liquidationPair;

  const available = await withRetry(() =>
    publicClient.readContract({
      address: pair,
      abi: liquidationPairAbi,
      functionName: "liquidatableBalanceOf",
    }),
  );

  if (available === 0n) return;

  const amountOut = config.maxAmountOut !== undefined ? minBigInt(available, config.maxAmountOut) : available;

  const [amountIn, tokenIn] = await withRetry(() =>
    Promise.all([
      publicClient.readContract({
        address: pair,
        abi: liquidationPairAbi,
        functionName: "computeExactAmountIn",
        args: [amountOut],
      }),
      publicClient.readContract({
        address: pair,
        abi: liquidationPairAbi,
        functionName: "tokenIn",
      }),
    ]),
  );

  const [balance, allowance] = await withRetry(() =>
    Promise.all([
      publicClient.readContract({ address: tokenIn, abi: erc20Abi, functionName: "balanceOf", args: [keeperAddress] }),
      publicClient.readContract({
        address: tokenIn,
        abi: erc20Abi,
        functionName: "allowance",
        args: [keeperAddress, pair],
      }),
    ]),
  );

  // dry-run 必须 100% 只读：approve 与 swap 都跳过。
  if (config.dryRun) {
    log(
      `[liquidation][dry-run] available=${available} amountOut=${amountOut} amountIn=${amountIn} ` +
        `prizeBalance=${balance} allowance=${allowance} sufficient=${balance >= amountIn}`,
    );
    return;
  }

  if (balance < amountIn) {
    warn(
      `[liquidation] prize token balance ${balance} < required amountIn ${amountIn}; skipping. ` +
        `Fund keeper wallet ${keeperAddress} with prize token.`,
    );
    return;
  }

  if (allowance < amountIn) {
    const approveAmount = (amountIn * APPROVE_MARGIN_NUM) / APPROVE_MARGIN_DEN;
    const approveHash = await withRetry(() =>
      walletClient.writeContract({
        address: tokenIn,
        abi: erc20Abi,
        functionName: "approve",
        args: [pair, approveAmount],
      }),
    );
    await publicClient.waitForTransactionReceipt({ hash: approveHash, timeout: RECEIPT_TIMEOUT_MS });
    log(`[liquidation] approved ${approveAmount} prize to pair (tx ${approveHash})`);
  }

  const swapHash = await withRetry(() =>
    walletClient.writeContract({
      address: pair,
      abi: liquidationPairAbi,
      functionName: "swapExactAmountOut",
      args: [amountOut, keeperAddress],
    }),
  );
  const receipt = await publicClient.waitForTransactionReceipt({ hash: swapHash, timeout: RECEIPT_TIMEOUT_MS });

  const decoded = parseEventLogs({ abi: liquidationPairAbi, logs: receipt.logs });
  const event = decoded.find((evt) => evt.eventName === "Liquidation");
  if (event) {
    const args = event.args as { amountIn: bigint; amountOut: bigint };
    log(
      `[liquidation] OK tx=${swapHash} actualAmountIn=${args.amountIn} actualAmountOut=${args.amountOut} ` +
        `(requested amountOut=${amountOut})`,
    );
  } else {
    // 合约在 available==0 时返回 0 且不发事件——此处理论上不会触发（前面已短路），但保留兜底日志。
    log(`[liquidation] tx=${swapHash} mined but no Liquidation event (amountOut may have clamped to 0)`);
  }
}
