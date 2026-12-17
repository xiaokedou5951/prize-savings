# 跨模块接口契约

> 本篇是最易漂移的粘合层：ABI/地址/事件如何从合约单向生成并被 frontend / keeper / subgraph 消费。改任何 ABI、事件、schema 必须在同 PR 内同步本篇。

## 1. ABI / 地址 / 类型生成链路

```mermaid
flowchart LR
    SOL["contracts/src/**.sol"] -->|forge build| OUT["contracts/out/**/*.json<br/>（Foundry 产物，不入库）"]
    OUT -->|pnpm contracts:abis<br/>scripts/gen-abis.mjs| ABI["packages/contracts/src/abis/*.ts<br/>（TS as const，viem 字面量类型）"]
    OUT -->|同一脚本| SG["subgraph/abis/*.json<br/>（原始 JSON，graph-cli 引用）"]
    ABI --> IDX["packages/contracts/src/index.ts"]
    DEP["packages/contracts/deployments/*.json<br/>部署清单 SSOT"] -->|sync-deployments.mjs generate| GEN["src/generated/deployments.ts<br/>（DEPLOYMENTS）"]
    GEN --> IDX
    DEP -.生成.-> NET["subgraph/networks.json<br/>（地址/startBlock）"]
    IDX --> FE["frontend<br/>transpilePackages 源码直编"]
    IDX --> KP["keeper"]
    SG --> SUBGRAPH["subgraph.yaml dataSources<br/>prepare.mjs 渲染"]
    NET --> SUBGRAPH
    SUBGRAPH -.查询.-> FE
```

图注：上游只有 `contracts/` 一个事实源；TS 侧只允许消费 `@prize-savings/contracts` 的导出，禁止在业务代码内联手写 ABI。`subgraph/abis/*.json` 与 TS ABI 同源（都从 `contracts/out` 抽 `abi` 数组），由同一脚本单向产出；`subgraph/networks.json` 由 `deployments/*.json` 经 `sync-deployments.mjs generate` 生成（见 §2 副本链路说明）。前端历史开奖/领取数据另经运行中的 subgraph 查询服务读取，端点由 `Deployment.subgraphUrl` 提供（P2-4）。

**再生成（一条命令）**：仓库根执行 `pnpm contracts:abis`，会先 `forge build` 再运行 [scripts/gen-abis.mjs](../../scripts/gen-abis.mjs) 覆盖写出 5 个 TS ABI 文件 **外加 4 个 subgraph 用的原始 JSON ABI**（PrizeVault / PrizePool / LiquidationPair / RngRelay）；`erc20Abi` 是手写最小集不在生成范围内。生成器输出是确定性的（`JSON.stringify(abi, null, 2)`），接口未变时重跑不应产生 diff，CI 对 `packages/contracts/src/abis` 与 `subgraph/abis` 两个目录都做 `git diff --exit-code` 校验。

当前生成物（[packages/contracts/src/abis/](../../packages/contracts/src/abis/)）：

| 导出 | 来源 |
|------|------|
| `prizeVaultAbi` | `contracts/out/PrizeVault.sol/PrizeVault.json` |
| `prizePoolAbi` | `contracts/out/PrizePool.sol/PrizePool.json` |
| `twabControllerAbi` | `out/**/ITwabController.json`（接口 ABI） |
| `liquidationPairAbi` | `out/LiquidationPair.sol/LiquidationPair.json` |
| `rngRelayAbi` | `out/RngRelay.sol/RngRelay.json` |
| `erc20Abi` | 手写最小集（`approve/allowance/balanceOf/decimals/symbol`） |

**有意不导出的 ABI**：`AaveYieldVault`（收益源适配器）不在 `gen-abis.mjs` 生成目标内——它只被 PrizeVault 以 `IERC4626` 语义消费，前端/keeper 均不直接调用；且适配器仅在无 Aave StataToken 的市场作为部署期回退存在（[ADR-0005](../decisions/ADR-0005-yield-source-stata-first.md)），ABI 不进 SDK 可避免消费方对可选组件产生依赖。

**地址 SSOT**：[deployments/](../../packages/contracts/deployments/) 的 `<chainId>.json` 为事实源，经 `sync-deployments.mjs generate` 生成 `DEPLOYMENTS`（`getDeployment(chainId)` 只查生成映射，不再读 `NEXT_PUBLIC_*` 地址变量）。正式部署入库；本地/临时部署写入 `<chainId>.local.json` 整套覆盖。31337 为零配置本地部署的固定地址；84532（Base Sepolia）已于 2026-12-02 真实部署后回填（回填流程见 [deployment.md](deployment.md) 的测试网 runbook）。

## 2. 事件 → subgraph 映射

subgraph **已落地（P2-3）**：[schema.graphql](../../subgraph/schema.graphql) 定义 9 个实体，[subgraph.template.yaml](../../subgraph/subgraph.template.yaml) 经 [prepare.mjs](../../subgraph/prepare.mjs) 按目标链渲染出 `subgraph.yaml`，4 个 dataSource（PrizePool / RngRelay / LiquidationPair / PrizeVault）覆盖下表全部事件。实现细节见 [subgraph/ARCHITECTURE.md](../../subgraph/ARCHITECTURE.md)。下表是合约事件与目标实体的**契约约定**（以源码事件签名为准）：

| 合约事件 | indexed 字段 | 目标实体 | 用途 |
|----------|--------------|----------|------|
| `PrizePool.DrawAwarded(drawId, winningRandomNumber, drawAmount)` | `drawId` | `Draw`（id=drawId，存随机数与奖池额） | 开奖列表、详情页 |
| `PrizePool.PrizeClaimed(drawId, tier, winner, amount)` | `drawId,tier,winner` | `PrizeClaim`（关联 `Draw`） | 中奖记录、已领取状态 |
| `PrizePool.DrawManagerSet(drawManager)` | — | `ProtocolState`（单例 id="1"） | 开奖者变更审计 |
| `RngRelay.DrawRequested(requestId)` | `requestId` | `DrawRequest`（status=pending，drawId 留空） | 追踪 VRF 请求状态 |
| `RngRelay.DrawFulfilled(requestId, drawId, randomNumber)` | `requestId,drawId` | `DrawRequest` → fulfilled + 回填 drawId/randomNumber，关联 `Draw` | 开奖成功，记录随机数 |
| `RngRelay.DrawFailed(requestId, randomNumber)` | `requestId` | `DrawRequest` → failed | 开奖失败（awardDraw revert），需 keeper 重试或 owner reset |
| `LiquidationPair.Liquidation(sender, receiver, amountIn, amountOut)` | `sender,receiver` | `Liquidation`（清算流水） | 收益注入明细、清算者激励统计 |
| ERC-4626 `Deposit(sender,owner,assets,shares)` | `sender,owner` | `Deposit` + 聚合 `VaultAccount` | 存款流水 |
| ERC-4626 `Withdraw(sender,receiver,owner,assets,shares)` | `sender,receiver,owner` | `Withdrawal` + 聚合 `VaultAccount` | 赎回流水 |
| ERC-20 `Transfer`（pvUSDC 份额，经 TwabERC20 抛出） | `from,to` | `ShareTransfer`（份额变动流水） | TWAB 之外的链上明细 |

> **签名以源码为准**：`DrawRequested` 只有 `requestId`（无 drawId）——`requestDraw` 时 drawId 尚未算出，drawId 在 VRF 回调 `awardDraw` 内才确定，故 `DrawRequest.drawId` 在 `DrawFulfilled` 时回填。`Deposit`/`Withdraw` 事件首参在 ABI 中名为 `sender`（即 msg.sender/caller）。schema 中金额一律存 `BigInt!`（token 最小单位整数），展示侧再格式化。
>
> `Liquidation` 事件携带的是**钳制后**的实际成交值：当请求 `amountOut` 超过 `liquidatableBalanceOf()` 时合约先上钳再成交，请求量与成交量不同时以事件值为准（测试见 `LiquidationPair.t.sol` 的两个 swap 用例）。无可清算 yield（`amountOut == 0`）时不成交也不抛事件。
>
> **副本链路**：`subgraph/abis/*.json` 由 `scripts/gen-abis.mjs` 从 `contracts/out` 单向生成（与 TS ABI 同源）；`subgraph/networks.json` 由 `sync-deployments.mjs generate` 从 `deployments/*.json` 生成（本地用 `networks.local.json` 整套覆盖）——改地址或事件时须同 PR 同步（生成器重跑 + `subgraph.yaml` 重新渲染），CI 会校验无 diff。
>
> 前端的开奖/领取历史已切换为查 subgraph（见 [use-draws.ts](../../frontend/src/hooks/use-draws.ts)），端点取自 `Deployment.subgraphUrl`（来自部署清单），不再用 `getContractEvents` 直读。

## 3. keeper ↔ 合约交互面

keeper 的**收益清算循环（P2-1）与到期开奖循环（P2-2）均已实现**（[keeper/src/liquidation.ts](../../keeper/src/liquidation.ts)、[keeper/src/draw.ts](../../keeper/src/draw.ts)、runner [keeper/src/index.ts](../../keeper/src/index.ts)）。调用面：

```mermaid
sequenceDiagram
    participant K as keeper
    participant V as PrizeVault
    participant P as LiquidationPair
    participant R as RngRelay
    participant C as VRF Coordinator
    participant Pool as PrizePool

    loop 每个周期
        K->>V: liquidatableBalanceOf()
        K->>P: computeExactAmountIn(amountOut)（价差为清算激励）
        K->>P: swapExactAmountOut(amountOut, keeper)
        Note over P: 奖币 transferFrom keeper→PrizePool<br/>yield transferTokensOut→keeper
        K->>R: requestDraw()（无许可；RngRelay 校验 draw 到期且无 in-flight 请求）
        R->>C: requestRandomWords(nativePayment)
        C-->>R: fulfillRandomWords(randomWord)
        R->>Pool: awardDraw(randomWord)
        Note over R: try/catch 包裹 awardDraw：<br/>成功 emit DrawFulfilled，失败 emit DrawFailed<br/>无论成败均清空 pendingRequestId
    end
```

| 调用 | 权限要求 | 环境变量 |
|------|----------|----------|
| `LiquidationPair.swapExactAmountOut` | 需持有奖币并 `approve` pair；无私钥白名单（无许可清算） | `RPC_URL`、`PRIVATE_KEY`（可选 `LIQUIDATION_POLL_INTERVAL_MS`、`LIQUIDATION_MAX_AMOUNT_OUT`、`LIQUIDATION_DRY_RUN`） |
| `RngRelay.requestDraw` | 无许可（permissionless）；内部校验 `block.timestamp >= nextDrawStart` 且 `pendingRequestId == 0` | 同上 |
| `RngRelay.setSubId` / `setKeyHash` / `setRequestConfirmations` / `setCallbackGasLimit` / `resetPendingRequest` | `onlyOwner`（部署者） | — |

keeper 不直接触碰 PrizeVault 的资金路径，只经由 `LiquidationPair` 的公开清算函数获取激励。开奖不再由 keeper 注入随机数，而是通过 `RngRelay` 请求 Chainlink VRF，回调中由 RngRelay 调用 `PrizePool.awardDraw`（[ADR-0003](../decisions/ADR-0003-keeper-injected-rng-over-pfda.md) 已废弃）。

## 4. 前端消费约定

- 只读批量请求统一走 wagmi `useReadContracts`（multicall），写交易走 `useWriteContract` + `waitForTransactionReceipt`，hooks 清单见 [frontend/ARCHITECTURE.md](../../frontend/ARCHITECTURE.md)。唯一例外：历史开奖/领取数据走 subgraph GraphQL（端点取自 `Deployment.subgraphUrl`，来自部署清单），不走链上 `getContractEvents`。
- viem 类型映射：`uint8/uint32 → number`、`uint256/address` 之外的动态类型按 viem 默认；所有 `uint256` 以 `bigint` 处理，UI 层经 [format.ts](../../frontend/src/lib/format.ts) 格式化。
- 链与地址：`chains = [foundry, baseSepolia]`，`NEXT_PUBLIC_CHAIN_ID` 选择默认链（31337 / 84532，见 [chains.ts](../../frontend/src/lib/config/chains.ts)）；地址解析经 `useDeployment()`（`getDeployment` 查生成映射），零地址占位或该链清单缺失时各查询 hook 整体 `enabled: false`。
