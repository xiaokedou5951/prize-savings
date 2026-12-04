import { loadConfig } from "./config.js";
import { createClients } from "./clients.js";
import { runLiquidationTick } from "./liquidation.js";

/**
 * P2-1 实现范围：清算循环（liquidation tick）。
 * 开奖循环（requestDraw / VRF 监控）属 P2-2，见下方 TODO 占位。
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const clients = await createClients(config.rpcUrl, config.privateKey);

  console.log(
    `[keeper] boot chainId=${clients.chainId} keeper=${clients.keeperAddress} ` +
      `prizePool=${clients.deployment.prizePool} liquidationPair=${clients.deployment.liquidationPair} ` +
      `pollIntervalMs=${config.pollIntervalMs} dryRun=${config.dryRun}`,
  );

  let inFlight = false;
  let shuttingDown = false;
  let currentTick: Promise<void> | undefined;

  const tick = (): void => {
    if (inFlight || shuttingDown) return;
    inFlight = true;
    currentTick = (async () => {
      try {
        await runLiquidationTick({ clients, config });
      } catch (err) {
        // 单次 tick 错误不杀死循环；等 receipt 超时也走这里，从而释放 inFlight 锁。
        console.error("[keeper] tick error:", err instanceof Error ? err.message : err);
      } finally {
        inFlight = false;
      }
    })();
  };

  // TODO(P2-2): 开奖循环。轮询 PrizePool.nextDrawStart()，到点后调 RngRelay.requestDraw()，
  //   并监控 pendingRequestId 归零 / DrawFulfilled 事件。与清算 tick 共用 inFlight 锁。
  // const runDrawTick = async () => { ... };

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

const RECEIPT_DRAIN_MS = 3_000;

main().catch((err) => {
  console.error("[keeper] fatal startup error:", err instanceof Error ? err.message : err);
  process.exit(1);
});
