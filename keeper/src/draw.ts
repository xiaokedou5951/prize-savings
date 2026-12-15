import { parseEventLogs } from "viem";
import { rngRelayAbi, prizePoolAbi } from "@prize-savings/contracts";
import { withRetry } from "./retry.js";
import { sendContractTxWithBump } from "./gas.js";
import { log, warn } from "./logger.js";
import type { KeeperConfig } from "./config.js";
import type { Clients } from "./clients.js";

export interface DrawContext {
  clients: Clients;
  config: KeeperConfig;
}

// VRF 回调超过该时长未清零 pendingRequestId → 告警一次（回调可能失败 / 订阅问题）。
const PENDING_STUCK_WARN_MS = 5 * 60_000;

// 跨 tick 持久的内存态（单进程 keeper）。lastPendingId=0 表示当前无在途请求。
let lastPendingId = 0n;
let pendingSince: number | null = null;
let stuckWarned = false;
let lastSeenNext: bigint | null = null;
// 发出请求那一刻的 nextDrawStart，用于回调后判定 draw 是否真正推进（区分成功 / DrawFailed）。
let nextAtRequest: bigint | null = null;

// DrawFailed 退避状态机（跨 tick 内存态，单进程 keeper）。
// consecutiveDrawFailures：连续失败次数；drawRetryNotBefore：冷却结束时间戳（0=无冷却）；
// failedAtNext：失败时的 nextDrawStart，用于检测「draw 已被推进（自己或他人）」→ 清零退避。
let consecutiveDrawFailures = 0;
let drawRetryNotBefore = 0;
let failedAtNext: bigint | null = null;
function resetDrawBackoff(): void {
  consecutiveDrawFailures = 0;
  drawRetryNotBefore = 0;
  failedAtNext = null;
}

/**
 * 单次开奖 tick：
 *   1. 读 RngRelay.pendingRequestId + PrizePool.nextDrawStart。
 *   2. pending != 0 → VRF 在途，等待回调清零；超时告警一次（不刷屏）。
 *   3. pending 由非零归零 → 对比 nextDrawStart 是否推进：推进=DrawFulfilled 成功，
 *      未推进=DrawFailed（回调中 awardDraw revert）→ 告警一次。
 *   4. 未到期（链上 now < nextDrawStart）→ 仅在 nextDrawStart 变化时 log 一次，其余静默。
 *   5. 到期 + dry-run → 只打印意图，不广播（100% 只读）。
 *   6. 到期非 dry-run → requestDraw，等 receipt，解析 DrawRequested 取 requestId。
 * 用链上 getBlockTimestamp() 判到期（避免墙钟 skew 导致提前请求被 revert）。
 * 错误抛出由 runner 捕获并按签名去重打印，不杀死循环。
 */
export async function runDrawTick(ctx: DrawContext): Promise<void> {
  const { clients, config } = ctx;
  const { publicClient, deployment } = clients;
  const rng = deployment.rngRelay;
  const pool = deployment.prizePool;

  const [pending, next] = await withRetry(() =>
    Promise.all([
      publicClient.readContract({ address: rng, abi: rngRelayAbi, functionName: "pendingRequestId" }),
      publicClient.readContract({ address: pool, abi: prizePoolAbi, functionName: "nextDrawStart" }),
    ]),
  );
  const nextTs = BigInt(next);

  // 若自上次失败后有任何 draw 推进（自己或他人开奖成功），清零退避，恢复正常节奏。
  if (failedAtNext !== null && nextTs > failedAtNext) {
    resetDrawBackoff();
  }

  // —— 在途请求：等待 VRF 回调清零 ——
  if (pending !== 0n) {
    if (pending !== lastPendingId) {
      lastPendingId = pending;
      pendingSince = Date.now();
      stuckWarned = false;
      nextAtRequest = nextTs;
      log(`[draw] requestId=${pending} in flight, waiting for VRF callback...`);
    } else if (pendingSince !== null) {
      const waited = Date.now() - pendingSince;
      if (waited > PENDING_STUCK_WARN_MS && !stuckWarned) {
        stuckWarned = true;
        warn(
          `[draw] pending request ${pending} stuck for ${Math.round(waited / 1000)}s; ` +
            `VRF callback may have failed. Owner: check VRF subscription / setCallbackGasLimit / resetPendingRequest.`,
        );
      }
    }
    return;
  }

  // —— pending 由非零归零：判定成功 / 失败 ——
  if (lastPendingId !== 0n) {
    if (nextAtRequest !== null && nextTs > nextAtRequest) {
      resetDrawBackoff();
      log(`[draw] request ${lastPendingId} fulfilled → pendingRequestId cleared, draw advanced`);
    } else {
      consecutiveDrawFailures++;
      const delay = Math.min(
        config.drawBackoffBaseMs * 2 ** (consecutiveDrawFailures - 1),
        config.drawBackoffCapMs,
      );
      drawRetryNotBefore = Date.now() + delay;
      failedAtNext = nextTs;
      warn(
        `[draw] DrawFailed #${consecutiveDrawFailures}: pending cleared but nextDrawStart unchanged (${nextTs}). ` +
          `Backing off ${Math.round(delay / 1000)}s before retry. Check VRF callback gas / awardDraw.`,
      );
    }
    lastPendingId = 0n;
    pendingSince = null;
    stuckWarned = false;
    nextAtRequest = null;
  }

  // —— 未到期 ——
  // 用链上最新区块时间戳判到期（避免墙钟 skew 导致提前请求被 revert）。
  // 不直接用 getBlockTimestamp：部分 viem 版本该 action 类型缺失，getBlock 更通用。
  const block = await withRetry(() => publicClient.getBlock({ blockTag: "latest" }));
  const now = block.timestamp;
  if (now < nextTs) {
    if (lastSeenNext !== nextTs) {
      lastSeenNext = nextTs;
      const inSecs = Number(nextTs - now);
      log(`[draw] next draw due at ${nextTs} (in ${inSecs}s), not requesting yet`);
    }
    return;
  }
  lastSeenNext = nextTs;

  // —— 到期 + dry-run ——
  if (config.dryRun) {
    log(`[draw][dry-run] would requestDraw now=${now} nextDrawStart=${nextTs}`);
    return;
  }

  // —— DrawFailed 退避冷却：本 tick 不请求 ——
  if (drawRetryNotBefore !== 0 && Date.now() < drawRetryNotBefore) {
    log(
      `[draw] in backoff cooldown until ${new Date(drawRetryNotBefore).toISOString()} ` +
        `(DrawFailed #${consecutiveDrawFailures}), not requesting this tick`,
    );
    return;
  }

  // —— 到期：请求开奖（无许可）——
  const { hash, receipt } = await sendContractTxWithBump(
    clients,
    { address: rng, abi: rngRelayAbi, functionName: "requestDraw" },
    config,
  );
  const decoded = parseEventLogs({ abi: rngRelayAbi, logs: receipt.logs });
  const req = decoded.find((evt) => evt.eventName === "DrawRequested");
  const requestId = req ? (req.args as { requestId: bigint }).requestId : null;
  log(`[draw] requestDraw OK tx=${hash}` + (requestId !== null ? ` requestId=${requestId}` : ""));

  // 立即登记在途状态，不要等下一个 tick 读到 pending!=0 才登记：
  // Base Sepolia 上 VRF 常在一个 poll 周期内 fulfill，若 pending 在两次读之间归零，
  // 延迟登记会导致「in flight / fulfilled」过渡日志全丢，且 DrawFailed 检测分支
  // （依赖 lastPendingId!=0）进不去——表现为静默连开，看起来像重复开奖。
  if (requestId !== null) {
    lastPendingId = requestId;
    pendingSince = Date.now();
    stuckWarned = false;
    nextAtRequest = nextTs;
    log(`[draw] requestId=${requestId} in flight, waiting for VRF callback...`);
  }
}
