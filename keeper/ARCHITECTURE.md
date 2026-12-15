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
- viem 客户端必须传真实 `chain`（`base` 主网 8453 / `baseSepolia` 84532 / `foundry` 31337，见 [clients.ts](src/clients.ts) `resolveChain`），否则 EIP-1559 费率估算退化（gas bump 的前提是费率估算正确）；未知链兜底 `defineChain` 仅保 tx 序列化可用。

## 退避与 gas bump（主网硬化）

主网长期无人值守需覆盖三类故障，均已实现并通过 V6 testnet soak 验证（见 [../docs/testing/keeper-soak-checklist.md](../docs/testing/keeper-soak-checklist.md) 「Soak 记录」；R9 已翻为「已缓解」）：

1. **DrawFailed 退避**（[src/draw.ts](src/draw.ts)）：`pendingRequestId` 归零后若 `nextDrawStart` 未推进 → 判定 `DrawFailed`，进入指数退避 `delay = min(base · 2^(n-1), cap)`（默认 base 60s / cap 30min），冷却期内本 tick 不请求；任何观察到的 draw 推进（自己或他人开奖成功）立即清零退避计数，恢复正常节奏。避免 awardDraw 持续 revert 时每 15s 烧一次 VRF 订阅 ETH。
2. **gas bump + nonce 竞争窗口**（[src/gas.ts](src/gas.ts) `sendContractTxWithBump`；draw 的 `requestDraw` 与清算的 `approve` / `swapExactAmountOut` 全部接入）：
   - nonce 只在入口用 `getTransactionCount({ blockTag: "pending" })` 捕获一次，bump 全程复用同一 nonce（replacement tx 语义），杜绝超时后换新 nonce 导致的 nonce 乱序 / 重复交易。
   - **竞争窗口守卫**：每次重发前先 `findConfirmedReceipt` 确认旧 hash 没有在等待期间被确认。
   - 发送阶段的 `nonce too low` 视为「已确认」→ 取 receipt（不致死）；`replacement transaction underpriced` 视为「提费不足」→ 同 attempt 内强制抬升费率下限重发（有界，不消耗 attempt 配额）；两者通过 `withRetry` 的 `shouldRetry` 谓词排除，不当 RPC 抖动重试。
   - 费率单调递增 `max(重估 × mult, 上次 × 110%)`，满足 geth replacement ≥110% 规则；`mult` 必须 > 1.1（[config.ts](src/config.ts) 校验），默认 1.5。
   - 默认最多 3 次 attempt、每次等 90s 未确认则 bump；超出抛错由 `runGuarded` 捕获（不杀死循环）。
3. **Base 主网链注册**（[src/clients.ts](src/clients.ts)）：`resolveChain` 增加 `base`（8453）分支，EIP-1559 费率估算走官方预设——gas bump 正确工作的前提。

新增可选 env（均有默认值，见 [src/config.ts](src/config.ts) / [.env.example](.env.example)）：

| env | 默认 | 说明 |
|-----|------|------|
| `DRAW_BACKOFF_BASE_MS` | `60000` | DrawFailed 退避起始延迟 |
| `DRAW_BACKOFF_CAP_MS` | `1800000` | 退避上限（30min） |
| `GAS_BUMP_MULTIPLIER` | `1.5` | bump 费率倍率，必须 > 1.1 |
| `GAS_BUMP_MAX_ATTEMPTS` | `3` | 最大 bump 次数 |
| `GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS` | `90000` | 每次 attempt 等确认的超时 |

> dry-run 路径在 [src/draw.ts](src/draw.ts) / [src/liquidation.ts](src/liquidation.ts) 已提前 return，**不触达** `sendContractTxWithBump`（bump 函数内不二次检查 dryRun，单一职责）。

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
- 开奖循环已实现（P2-2）：draw 到期自动调 `requestDraw` 并监控 VRF 回调；`DrawFailed`（回调中 awardDraw revert）通过 `nextDrawStart` 未推进检测，触发指数退避后再重试（见上「退避与 gas bump」，V6 soak 已验证）。
- 单实例运行；draw 与清算同 tick 串行（draw 在前）。写交易统一走 `sendContractTxWithBump`（同 nonce 提费重发，见上），不再用固定超时后换新 nonce 重发——开奖时效优先，主网硬化已覆盖 nonce 乱序与重复交易。
