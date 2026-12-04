# keeper 模块架构

清算与开奖机器人（Node + TypeScript + viem）。系统级交互时序见 [../docs/architecture/module-contracts.md](../docs/architecture/module-contracts.md) 第 3 节。

**实现状态**：
- ✅ **收益清算循环（P2-1，已实现）**：见 [src/liquidation.ts](src/liquidation.ts) + runner [src/index.ts](src/index.ts)。
- ✅ **到期开奖循环（P2-2，已实现）**：见 [src/draw.ts](src/draw.ts) + runner [src/index.ts](src/index.ts)。

## 职责（两个循环动作）

1. **收益清算（无许可，已实现）**：轮询 `LiquidationPair.liquidatableBalanceOf()`；有可清算收益时，按 `computeExactAmountIn(amountOut)` 出价，确保本机器人持有奖币并已 `approve` pair（不足则自动 approve `amountIn` + 5% 余量），调 `swapExactAmountOut(amountOut, keeper)`——奖币注入 PrizePool，yield 转给机器人作为激励。实际清算金额以 `Liquidation` 事件为准（合约会上钳）。
2. **到期开奖（无许可，已实现 P2-2）**：轮询 `PrizePool.nextDrawStart()`；到点后调 `RngRelay.requestDraw()` 触发 Chainlink VRF，VRF 回调中 RngRelay 自动执行 `awardDraw`。随机数完全来自 VRF，keeper 不生成也不注入。通过对比 `pendingRequestId` 归零前后 `nextDrawStart` 是否推进，区分 `DrawFulfilled`（成功）与 `DrawFailed`（回调中 awardDraw revert），失败告警一次（不重复刷屏）。

合约地址不硬编码：统一从 `@prize-savings/contracts` 的 `getDeployment(chainId)` 取（SSOT）。

## 落地约束

- 私钥只从 `.env` 读（`PRIVATE_KEY`、`RPC_URL`，见 [.env.example](.env.example)），禁止入仓、禁止打日志。
- 开奖无许可：`drawManager` 是 RngRelay（部署时设定），任何地址（含 keeper）都可调 `requestDraw()` 触发开奖，无需 `setDrawManager` 授权。
- 清算与开奖必须幂等可重试：链上权限/余额校验已覆盖重复调用，机器人侧需对交易 revert、nonce 冲突、RPC 抖动做重试与退避。
- keeper 离线只影响开奖时效，**不影响用户资金与赎回**，不需要紧急熔断设计。
- **运行时走 tsx**：`@prize-savings/contracts` 的 `main` 指向 TS 源码（无构建产物），`node` 无法直接加载 `.ts`；tsx 在运行时转译，静态 import 可正常解析。CI 的 `keeper:build` 是 `tsc --noEmit` 纯类型门，**不产生也不校验运行时产物**——部署前必须本地做一次 `tsx` 启动冒烟。
- viem 客户端必须传真实 `chain`（`baseSepolia` / `foundry`），否则 EIP-1559 费率市场退化。

## 命令

```bash
pnpm keeper:dev      # tsx watch src/index.ts（开发热重载）
pnpm keeper:build    # tsc --noEmit 纯类型检查（CI gate，不产出 dist）
pnpm keeper:start    # tsx src/index.ts（生产运行）
```

## 运行

完整 runbook（前置条件、dry-run 冒烟、本地造收益联调、进程管理、已知限制）见 [../docs/architecture/deployment.md](../docs/architecture/deployment.md) 的「keeper 运行（runbook）」节。速查：

```bash
pnpm install
cp keeper/.env.example keeper/.env   # 填 RPC_URL / PRIVATE_KEY
pnpm keeper:build                    # 类型检查（不产出 dist）
LIQUIDATION_DRY_RUN=true pnpm keeper:start   # 只读冒烟：验证启动 + 读链，不发交易
pnpm keeper:start                            # 真实清算
```

- 启动日志不打印私钥；dry-run 跳过 `approve` 与 `swap`。
- keeper 钱包需持有 gas（ETH）与奖币；本地 / 测试网奖币为无权限 `MockERC20`，可自行 `mint`（见 runbook）。
- 开奖循环已实现（P2-2）：draw 到期自动调 `requestDraw` 并监控 VRF 回调；`DrawFailed`（回调中 awardDraw revert）通过 `nextDrawStart` 未推进检测并告警，keeper 会继续重试（M0 无退避，主网前评估加退避）。
- 单实例运行；draw 与清算同 tick 串行（draw 在前），draw 的 receipt 等待（最长 120s）会延迟该 tick 的清算——开奖时效优先，M0 可接受。
