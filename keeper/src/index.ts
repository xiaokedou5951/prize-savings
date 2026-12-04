import { prizePoolAbi } from "@prize-savings/contracts";
import { loadConfig } from "./config.js";
import { createClients } from "./clients.js";
import { runDrawTick } from "./draw.js";
import { runLiquidationTick } from "./liquidation.js";
import { withRetry } from "./retry.js";

const RECEIPT_DRAIN_MS = 3_000;

// 对相同错误签名只打印一次，避免持久 revert / RPC 抖动每 tick 刷屏；子 tick 成功后清除，
// 使下一次同类错误能再次告警。
const lastErrorSig = new Map<string, string>();
async function runGuarded(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    lastErrorSig.delete(name);
  } catch (err) {
    const sig = (err instanceof Error ? err.message : String(err)).slice(0, 160);
    if (lastErrorSig.get(name) !== sig) {
      lastErrorSig.set(name, sig);
      console.error(`[keeper] ${name} tick error:`, sig);
    }
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const clients = await createClients(config.rpcUrl, config.privateKey);

  console.log(
    `[keeper] boot chainId=${clients.chainId} keeper=${clients.keeperAddress} ` +
      `prizePool=${clients.deployment.prizePool} rngRelay=${clients.deployment.rngRelay} ` +
      `liquidationPair=${clients.deployment.liquidationPair} ` +
      `pollIntervalMs=${config.pollIntervalMs} dryRun=${config.dryRun} drawLoop=active`,
  );

  // 启动时读一次 nextDrawStart（失败不致命，draw tick 每轮会重读）。
  withRetry(() =>
    clients.publicClient.readContract({
      address: clients.deployment.prizePool,
      abi: prizePoolAbi,
      functionName: "nextDrawStart",
    }),
  )
    .then((next) => console.log(`[draw] nextDrawStart=${next} (chain epoch seconds)`))
    .catch(() => {});

  let inFlight = false;
  let shuttingDown = false;
  let currentTick: Promise<void> | undefined;

  const tick = (): void => {
    if (inFlight || shuttingDown) return;
    inFlight = true;
    currentTick = (async () => {
      try {
        // 串行执行避免同钱包 nonce 冲突；draw 在前（开奖时效优先于清算）。
        // 两个子 tick 各自隔离：一个失败不跳过另一个，统一在 finally 释放 inFlight 锁。
        await runGuarded("draw", () => runDrawTick({ clients, config }));
        await runGuarded("liquidation", () => runLiquidationTick({ clients, config }));
      } finally {
        inFlight = false;
      }
    })();
  };

  tick(); // 启动立即执行一次，不必等满一个 interval
  const interval = setInterval(tick, config.pollIntervalMs);

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[keeper] received ${signal}, draining in-flight tick...`);
    clearInterval(interval);
    if (currentTick) {
      // 给当前 tick 一个很短的收尾窗口：若它在提交 writeContract，尽量让广播落盘。
      // 但不等待 receipt（120s）——keeper 无状态，在途 tx 已进 mempool 会自行上链确认，
      // 阻塞 130s 会被容器编排器的 SIGKILL（通常 10–30s）打断，反而不优雅。
      await Promise.race([currentTick, new Promise<void>((resolve) => setTimeout(resolve, RECEIPT_DRAIN_MS))]);
    }
    console.log("[keeper] stopped");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[keeper] fatal startup error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
