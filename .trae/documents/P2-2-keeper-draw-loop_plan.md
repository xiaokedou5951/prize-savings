# P2-2 keeper 开奖循环 实现计划

## 范围

实现 keeper 的**到期开奖循环**（无许可）：轮询 `PrizePool.nextDrawStart()`，到点且无在途请求时调 `RngRelay.requestDraw()` 触发 Chainlink VRF，并监控 `pendingRequestId` 的 0→非0→0 生命周期。与 P2-1 清算循环共用 runner、`inFlight` 锁、`dryRun` 与重试基础设施。**不改任何合约 / ABI / 事件**——只消费既有接口。

## Repository Research

### 现有 keeper 结构（P2-1 已落地）
- `keeper/src/index.ts`：runner。单一定时器 `setInterval(tick, pollIntervalMs)`，`tick` 内仅调 `runLiquidationTick`，顶层 try/catch 吞错误释放 `inFlight` 锁；`SIGINT/SIGTERM` 优雅退出（等在途 tick 最长 3s）。已预留 `// TODO(P2-2)` 槽位（第 38-40 行）。
- `keeper/src/liquidation.ts`：`runLiquidationTick(ctx)` 范式——读链→短路→dry-run 打印→余额/授权检查→`writeContract`→`waitForTransactionReceipt`→`parseEventLogs` 取事件值。新 draw tick 复用此范式。
- `keeper/src/retry.ts`：`withRetry`（指数退避，默认 3 次）。`waitForTransactionReceipt` 不走重试，超时由上层捕获释放锁。
- `keeper/src/config.ts`：`KeeperConfig { rpcUrl, privateKey, pollIntervalMs, maxAmountOut?, dryRun }`。`dryRun` 来自 `LIQUIDATION_DRY_RUN`，目前语义仅覆盖清算写交易。
- `keeper/src/clients.ts`：`Clients { publicClient, walletClient, deployment, chainId, keeperAddress }`；`deployment` 来自 `getDeployment(chainId)`，**已含 `rngRelay` 与 `prizePool` 字段**（见 `packages/contracts/src/deployments.ts`）。
- 无单元测试框架；keeper 侧靠 `tsc --noEmit`（`pnpm keeper:build`）+ 运行时冒烟验证（与 P2-1 一致）。

### 合约语义（已核验源码）
- `RngRelay.requestDraw()`（[RngRelay.sol](file:///Users/mac/work/2026/web3/prize-savings/contracts/src/RngRelay/RngRelay.sol)）：`pendingRequestId != 0` → revert `RngRelayRequestInFlight`；`block.timestamp < nextDrawStart` → revert `RngRelayDrawNotReady`；否则请求 VRF 并置 `pendingRequestId = requestId`，emit `DrawRequested`。
- VRF 回调 `fulfillRandomWords`：try `_prizePool.awardDraw(randomNumber)` → 成功 emit `DrawFulfilled(requestId, drawId, randomNumber)`，失败 emit `DrawFailed`；**无论成败均清零 `pendingRequestId`**（防永久卡死）。
- `PrizePool.nextDrawStart() = drawPeriodOffset + (_drawId + 1) * drawPeriodSeconds`，仅在 `awardDraw` 成功（`_drawId++`）后推进。
- `awardDraw` 在无存款（`totalTwab == 0`）时**不 revert**——中奖判定延后到 `getClaimableAmount`（totalTwab=0 返回 0），draw 仍正常登记、`_drawId` 推进。故 keeper 不会因空奖池陷入「反复请求 VRF」死循环。
- `DrawFailed` 仅在回调 OOG 等异常时发生：此时 `nextDrawStart` 不推进、`pendingRequestId` 已清零 → keeper 下一轮自然重试（期望行为）；永久失败时靠 owner `setCallbackGasLimit` + `resetPendingRequest` 干预。

### SDK / ABI 可用性（已核验）
- `@prize-savings/contracts` 导出 `rngRelayAbi`、`prizePoolAbi`（[index.ts](file:///Users/mac/work/2026/web3/prize-savings/packages/contracts/src/index.ts)）。
- `rngRelayAbi` 含 `pendingRequestId`、`requestDraw`、事件 `DrawRequested`；`prizePoolAbi` 含 `nextDrawStart`。**ABI 无需重新生成**（不改合约），验证时跑 `pnpm contracts:abis` 应无 diff。

### 本地验证的 VRF 机制
- 本地 `VRFCoordinatorV2_5Mock` **不会自动回调**；需手动 `cast send $VRF "fulfillRandomWords(uint256,address)" $REQ_ID $RNG_RELAY` 触发（见 [manual-e2e-v2.1.md](file:///Users/mac/work/2026/web3/prize-savings/docs/testing/manual-e2e-v2.1.md) §5.7）。验证 pending→fulfilled 转换时需手动 fulfill。
- 本地默认 `drawPeriodOffset = block.timestamp` → `nextDrawStart` 在 24h 后。要让 draw 立即可请求：`cast rpc evm_increaseTime 86400 && cast rpc evm_mine`（无需改部署脚本）。

## Files and Modules

### 新增
- `keeper/src/draw.ts`：`runDrawTick(ctx)` 实现开奖循环单次 tick（模块级内存态跟踪在途请求，跨 tick 持久）。

### 修改
- `keeper/src/index.ts`：接入 `runDrawTick`，每个 tick 先跑 draw 再跑 liquidation，**两个子 tick 各自 try/catch 隔离**（一个失败不跳过另一个），统一在 `finally` 释放 `inFlight`；更新启动日志（标明 draw 循环激活、打印 `nextDrawStart`）；替换 `TODO(P2-2)` 注释与文件头说明。
- `keeper/src/config.ts`：仅文档注释——把 `dryRun` 语义从「清算」扩为「所有 keeper 写交易（清算 approve/swap + 开奖 requestDraw）」。env 变量名 `LIQUIDATION_DRY_RUN` 保持不变（向后兼容已有 `.env`）。
- `keeper/.env.example`：同步 `LIQUIDATION_DRY_RUN` 注释，注明开奖循环已激活、dry-run 会跳过 requestDraw。
- `keeper/ARCHITECTURE.md`：实现状态 draw 标 ✅；职责第 2 条去「待 P2-2」；「运行」节去掉「draw 到期仍需手工 requestDraw」。
- `docs/architecture/deployment.md`：runbook 开头去「开奖循环待 P2-2 / 手工 requestDraw」；「开奖冒烟」节注明 keeper 现可自动触发；「已知限制」删除「开奖循环未实现」；env 表 `LIQUIDATION_DRY_RUN` 描述覆盖开奖。
- `docs/architecture/module-contracts.md` §3：「开奖循环待 P2-2」→ 已实现。
- `docs/architecture/overview.md`：keeper 状态行 🟡→✅；Mermaid `bot -.待 P2-2.-> pool` → `bot --> pool`；图注更新。
- `docs/project-status.md`：P2-2 行标完成；G2 缺口关闭；第 102 行「待 P2-2」段落更新。
- `docs/testing/manual-e2e.md` 第 201 行：去掉「开奖触发仍待 P2-2」。

### 不修改
- 任何 `.sol` / ABI 生成物 / `deployments.ts`（接口未变）。
- `pnpm-lock.yaml`（无新依赖；viem/dotenv/tsx 已在 P2-1 就位）。

## Implementation Steps（依赖序）

1. **`keeper/src/draw.ts`** — 实现 `runDrawTick(ctx: { clients, config })`：
   - 读 `pendingRequestId`（RngRelay）与 `nextDrawStart`（PrizePool），`withRetry` + `Promise.all` 一次拉取。
   - 在途跟踪（模块级 `lastPendingId` / `pendingSince` / `stuckWarned` / `lastSeenNext` / `nextAtRequest` / `lastErrorSignature`）：
     - `pending != 0`：首次观测到该 requestId 时 log `[draw] requestId=… waiting for VRF callback`，并记下 `nextAtRequest = 当前 nextDrawStart`；超过 `PENDING_STUCK_WARN_MS = 300_000`（5 min）未清零时 warn 一次（提示 owner 查 VRF 回调 / `setCallbackGasLimit` / `resetPendingRequest`），之后静默不刷屏。`return`（不请求）。
     - `pending == 0` 且 `lastPendingId != 0`：
       - 若 `nextDrawStart > nextAtRequest`（`_drawId` 已推进）→ log `[draw] request … fulfilled → pendingRequestId cleared, draw advanced`，重置跟踪态（成功）。
       - 若 `nextDrawStart == nextAtRequest`（未推进）→ 判定 **开奖失败（DrawFailed）**：打 `[draw] WARNING: pending cleared but nextDrawStart unchanged — draw likely failed (DrawFailed); check VRF callback gas / awardDraw`，重置跟踪态。该 warn 仅在状态变化时打一次，后续重复失败静默，避免每 15s 刷屏。
   - 未到期（`now < nextDrawStart`）：`now` 取链上 `publicClient.getBlockTimestamp()`（避免墙钟 skew）。仅当 `nextDrawStart` 相对上次观测变化时 log 一次 `[draw] next draw due at <next> (in <seconds>s)`，其余 tick 静默。`return`。
   - 到期且 `config.dryRun`：log `[draw][dry-run] would requestDraw now=… nextDrawStart=…`，`return`（100% 只读，不广播）。
   - 到期非 dry-run：`withRetry` → `walletClient.writeContract({ address: rngRelay, abi: rngRelayAbi, functionName: "requestDraw" })`；`waitForTransactionReceipt`（timeout 120s，与清算一致）；`parseEventLogs` 找 `DrawRequested` 取 `requestId` 打日志 `[draw] requestDraw OK tx=… requestId=…`。失败抛错由 runner 捕获释放锁；runner 侧对相同错误签名做去重打印（持久 revert 不每 tick 刷屏）。
2. **`keeper/src/index.ts`** — 接入：
   - `import { runDrawTick } from "./draw.js";`
   - `tick` 体内：先 `await runDrawTick(ctx)`（自身 try/catch → `console.error("[keeper] draw tick error:", …)`），再 `await runLiquidationTick(ctx)`（同样隔离）；外层 `finally { inFlight = false }`。顺序：draw 在前，避免被清算的长 receipt 等待阻塞开奖请求。
   - 启动日志追加 `draw` 激活标识，并在启动时读一次 `nextDrawStart` 打印（`withRetry`，失败不致命）。
   - 替换文件头与 `TODO(P2-2)` 注释为现状说明。
3. **`keeper/src/config.ts` / `.env.example`** — 注释同步 dryRun 语义（无逻辑变更）。
4. **文档同步**（上文 Files 列表，同 PR 内完成）。
5. **验证**（见下）。

## Dependencies and Considerations

- **不改 ABI**：`rngRelayAbi` / `prizePoolAbi` 已具备所需函数与事件；`pnpm contracts:abis` 重跑应零 diff。若出现 diff，说明上游合约被误改，需先排查。
- **`dryRun` 复用**：`LIQUIDATION_DRY_RUN` 现作用于清算 + 开奖全部写交易。M0 不需要分别 dry-run；若未来需要可拆 `DRAW_DRY_RUN`，本次不做（避免 scope creep）。
- **单实例假设**：M0 单 keeper 实例。多实例时重复 `requestDraw` 会 revert `RngRelayRequestInFlight`（被 `withRetry` 吞掉→最终抛错→runner 捕获→下轮恢复），不会双重开奖或重复扣费；但会产生无效 revert 日志。文档已标注单实例。
- **顺序执行防 nonce 冲突**：同一钱包在同一 tick 内 draw 与 liquidation 串行，避免 viem 取到相同 nonce。代价：draw 的 `waitForTransactionReceipt`（最长 120s）会延迟同一 tick 的清算；M0 可接受（draw 时效优先），写入文档「已知限制」，避免运营方误判清算变慢为 bug。
- **私钥安全**：draw tick 不打印 `PRIVATE_KEY`；仅打印地址 / requestId / tx hash（与 P2-1 一致）。
- **错误日志去重**：runner 对 draw / liquidation 抛出的相同错误签名只打印一次，持久 revert（如订阅余额不足）不每 tick 刷屏。

## Validation

1. **类型门**：`pnpm keeper:build` → `tsc --noEmit` 通过（EXIT 0）。
2. **ABI 无漂移**：`pnpm contracts:abis` → `git status` 下 `packages/contracts/src/abis/` 无 diff。
3. **本地 E2E（anvil）**：
   - `pnpm chain`（终端 1）→ `pnpm deploy:local`（终端 2）。
   - 让 draw 到期：`cast rpc evm_increaseTime 86400 && cast rpc evm_mine`；`cast call $PRIZE_POOL "nextDrawStart()(uint32)"` 应 ≤ `cast block-number` 对应时间戳（或 `cast call` 读 `pendingRequestId` 为 0）。
   - **dry-run 冒烟**：`RPC_URL=… PRIVATE_KEY=$PK0 LIQUIDATION_DRY_RUN=true pnpm keeper:start` → 首个 tick 应打印 `[draw][dry-run] would requestDraw now=… nextDrawStart=…`，无交易广播。Ctrl-C 停。
   - **真实开奖**：去掉 dry-run 启动 → 观察 `[draw] requestDraw OK tx=… requestId=…`；随后**手动** `cast send $VRF "fulfillRandomWords(uint256,address)" $REQ_ID $RNG_RELAY` → 观察 keeper 日志 `[draw] request … fulfilled → pendingRequestId cleared, draw advanced`；`cast call $RNG_RELAY "pendingRequestId()(uint256)"` 为 0；`cast call $PRIZE_POOL "nextDrawStart()(uint32)"` 比之前 +86400（draw 已推进）。
   - **失败检测（可选）**：用极低 `VRF_CALLBACK_GAS_LIMIT` 重新部署使 `awardDraw` 回调 OOG → 手动 fulfill 后应触发 keeper `[draw] WARNING: … nextDrawStart unchanged — draw likely failed`，证明失败告警链路工作；重复失败不刷屏。（不强求，成功路径 + `nextDrawStart` 推进不变量已覆盖主逻辑。）
   - **不重复请求**：fulfill 前 keeper 各 tick 只 log「waiting for VRF callback」，不发第二笔 requestDraw（验证 `pendingRequestId != 0` 分支）。
   - **未到期不刷屏**：warp 前启动应只 log 一次「next draw due at …」，之后静默。
4. **清算不回归**：同 P2-1 流程造收益，确认一个 tick 内 draw（无操作，因已 fulfill 且未到期）+ liquidation 仍正常 approve/swap。
5. **优雅退出**：`SIGINT` 应打印 `[keeper] received SIGINT, draining… stopped` 并 `process.exit(0)`。

## Risks

- **本地验证依赖手动 fulfill**：mock 不自动回调，若忘记 fulfill，keeper 会在 5 min 后打 stuck warn（属预期告警，非缺陷）。真实 Base Sepolia 由 Chainlink 自动回调（~1-2 min）。
- **`DrawFailed` 后重试消耗 VRF 费用**：回调 OOG 等失败时 `pendingRequestId` 迅速清零但 `nextDrawStart` 不推进，keeper 每 `pollIntervalMs` 重试 `requestDraw`，可能持续消耗订阅 ETH。**已加固**：draw tick 通过「pending 归零前后 `nextDrawStart` 是否推进」区分成功 / 失败，失败时打 warn 一次（去重），让运维能感知而非静默。M0 不做退避节流（仍会重试），主网上线前评估加退避（与 P2-1 「无 gas fee bump」同类已知限制，写入文档）。`awardDraw` 正常路径不 revert（空奖池也成功），实际触发概率低。
- **墙钟 skew**：用链上 `getBlockTimestamp()` 判定到期，避免本地时钟偏差导致提前请求被 revert。
- **测试覆盖**：keeper 无单测框架（与 P2-1 一致）；draw 的链上正确性由 `contracts/test/` 中 RngRelay / PrizePool 既有测试覆盖，keeper 侧以 tsc + 运行时 E2E 为验收。
