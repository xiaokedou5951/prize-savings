# P2-3 subgraph 落地 实现计划（修订版）

> 修订记录：v1 审核后修正 6 项（CI 覆盖 subgraph/abis 与 subgraph.yaml 同步、.gitignore 补 generated/、prepare 改 .mjs 去 tsx 依赖、移出 matchstick、deploy 去 `--studio`（实现时核实 graph-cli 0.96 无该 flag，`graph deploy` 默认即 Studio）、明确 Studio 凭证交接）。

## 仓库调研结论

**当前状态（空脚手架）**：[subgraph/](file:///Users/mac/work/2026/web3/prize-savings/subgraph) 的 `schema.graphql` 仅占位注释，`subgraph.yaml` 为 `dataSources: []`，`src/` 与 `abis/` 为空。`subgraph/node_modules` 已装 **graph-cli 0.96.0 / graph-ts 0.38.2**（`.bin/graph` 可用），`codegen`/`build` 脚本已就位。缺口 **G4**（前端历史数据靠 viem `getContractEvents`，仅 anvil 可用）即为此项。

**事件 → 实体契约（已冻结于 [module-contracts.md §2](file:///Users/mac/work/2026/web3/prize-savings/docs/architecture/module-contracts.md)）**，调研发现**一处文档漂移必须同 PR 修正**：

- 文档表写 `RngRelay.DrawRequested(requestId, drawId)`，但源码 [IRngRelay.sol#L25](file:///Users/mac/work/2026/web3/prize-savings/contracts/src/interfaces/IRngRelay.sol#L25) 实际为 `event DrawRequested(uint256 indexed requestId);` —— **只有 requestId，没有 drawId**（`requestDraw` 时尚未算出 drawId，drawId 在 VRF 回调 `awardDraw` 内才确定）。映射需在 `DrawRequested` 时建 `DrawRequest(status=pending, drawId=null)`，到 `DrawFulfilled(requestId, drawId, randomNumber)` 再回填 drawId 并关联 `Draw`；`DrawFailed(requestId)` 标记 failed。

**实际事件签名（源码为准）**：

| 合约 | 事件 | indexed |
|------|------|---------|
| PrizePool | `DrawAwarded(uint32 drawId, uint256 winningRandomNumber, uint256 drawAmount)` | drawId |
| PrizePool | `PrizeClaimed(uint32 drawId, uint8 tier, address winner, uint256 amount)` | drawId, tier, winner |
| PrizePool | `DrawManagerSet(address drawManager)` | — |
| RngRelay | `DrawRequested(uint256 requestId)` | requestId |
| RngRelay | `DrawFulfilled(uint256 requestId, uint32 drawId, uint256 randomNumber)` | requestId, drawId |
| RngRelay | `DrawFailed(uint256 requestId, uint256 randomNumber)` | requestId |
| LiquidationPair | `Liquidation(address sender, address receiver, uint256 amountIn, uint256 amountOut)` | sender, receiver |
| PrizeVault (ERC-4626/ERC-20，继承 OZ) | `Deposit` / `Withdraw` / `Transfer` | owner / owner / from,to |

> 已实测 `contracts/out/PrizeVault.sol/PrizeVault.json` 的 ABI 含 `Approval, Deposit, OwnershipTransferred, Transfer, Withdraw` —— 继承事件齐全，一个 dataSource（PrizeVault 地址）即可覆盖 Deposit/Withdraw/Transfer，无需额外 ERC20 ABI。

**地址 SSOT**：[deployments.ts](file:///Users/mac/work/2026/web3/prize-savings/packages/contracts/src/deployments.ts) 已登记 31337（anvil 确定性地址）与 **84532（Base Sepolia 真实部署，2026-12-02 回填）**。subgraph 地址从该 SSOT 派生到 `networks.json`，避免手填漂移。

**前端消费（P2-4 会切换过来，schema 需覆盖）**：[use-draws.ts](file:///Users/mac/work/2026/web3/prize-savings/frontend/src/hooks/use-draws.ts) 当前聚合 `DrawAwarded` + `PrizeClaimed` 为 `{ drawId, winningRandomNumber, drawAmount, claims[] }` 倒序列表。schema 需能直接查出该结构。

**部署实例目标**：84532 Base Sepolia（真实合约已上链、已有真实 DrawAwarded 事件，block ~66420245，见 [manual-e2e §7.2](file:///Users/mac/work/2026/web3/prize-savings/docs/testing/manual-e2e-v2.1.md)）→ 部署到 **The Graph Studio**（Base Sepolia 测试网免费）。

## 待改文件与模块

| 文件 | 变更 |
|------|------|
| `subgraph/abis/*.json`（新建 4 个） | PrizePool / RngRelay / LiquidationPair / PrizeVault 的原始 JSON ABI，由生成器从 `contracts/out/**.json` 单向产出 |
| `scripts/gen-abis.mjs` | 扩展：除现有 TS ABI 外，再把同批 ABI 的原始 JSON 写到 `subgraph/abis/`（确定性、可 diff） |
| `subgraph/subgraph.template.yaml`（新建） | mustache 模板：dataSources + network/startBlock/地址占位 |
| `subgraph/networks.json`（新建） | 84532 与 31337 两套地址 + startBlock（地址取自 DEPLOYMENTS，标注为 SSOT 副本） |
| `subgraph/prepare.mjs`（新建） | 纯 node + mustache JS API，读 `networks.json` 按 `SUBGRAPH_NETWORK`（默认 84532）渲染模板 → `subgraph.yaml`（**不引入 tsx 依赖**） |
| `subgraph/schema.graphql` | 定义实体：Draw / PrizeClaim / DrawRequest / ProtocolState / Liquidation / Deposit / Withdrawal / VaultAccount / ShareTransfer |
| `subgraph/src/*.ts`（新建） | AssemblyScript 映射：prize-pool.ts / rng-relay.ts / liquidation-pair.ts / prize-vault.ts / lib/helpers.ts |
| `subgraph/subgraph.yaml` | 生成产物（提交入库，CI 用 diff 强制与模板同步） |
| `subgraph/package.json` | 加 `render`/`codegen`/`build`/`deploy` 脚本（均先调 `prepare.mjs` 渲染清单）；`deploy` = `prepare.mjs && graph deploy`（graph-cli 0.96 默认部署到 Studio，无 `--studio` flag）；加 devDep `mustache` |
| `.gitignore` | 加 `subgraph/generated/`（codegen 产物不入库） |
| `.github/workflows/ci.yml` | contracts  job 的 ABI diff 追加 `-- subgraph/abis`；新增 `subgraph` job：`pnpm install` → `pnpm subgraph:build`（render 84532 + codegen + build）→ `git diff --exit-code -- subgraph/subgraph.yaml` |
| `subgraph/ARCHITECTURE.md` | 从「空脚手架」更新为已实现状态（命令、网络、ABI 副本链路、BigInt 金额决策、部署 runbook） |
| `docs/architecture/module-contracts.md` §2 | 修正 `DrawRequested` 签名漂移；记录 ABI JSON 副本链路到 subgraph/abis；补 schema 实体表与 networks.json 副本说明 |
| `docs/project-status.md` | 里程碑快照刷新：subgraph 行进度、G4 状态、P2-3 标记 ✅ |

## 实现步骤（依赖序）

1. **ABI 生成链路**：扩展 `scripts/gen-abis.mjs`，在现有 TS 输出之后，把 PrizePool/RngRelay/LiquidationPair/PrizeVault 四个 artifact 的 `abi` 数组原样写到 `subgraph/abis/<Name>.json`（`JSON.stringify(abi, null, 2)`，确定性）。跑 `pnpm contracts:abis` 产出，校验四个文件存在且含所需事件（已实测 PrizeVault 含 Deposit/Withdraw/Transfer）。
2. **地址配置**：建 `subgraph/networks.json`，从 `DEPLOYMENTS` 复制 84532 与 31337 的 prizePool/rngRelay/liquidationPair/prizeVault 地址；84532 的 `startBlock` 用实际部署块（实现时 `cast` 查 PrizePool 合约创建块；查不到则用已知最早事件块 66420236 之前的保守值，如 66400000），31337 startBlock = 0。
3. **模板 + prepare**：建 `subgraph.template.yaml`（specVersion 1.0.0，schema file，4 个 dataSource：PrizePool / RngRelay / LiquidationPair / PrizeVault，各配 `{{network}}`/`{{address}}`/`{{startBlock}}`/abi/事件 handler 映射）；建 `prepare.mjs` 用 mustache 渲染出 `subgraph.yaml`。`subgraph.yaml` 提交入库，CI diff 强制同步。
4. **schema**：在 `schema.graphql` 定义实体（见下）。金额一律存 `BigInt!`（最小单位整数，避免精度损失，展示侧再格式化）。
5. **映射**：写 AssemblyScript handlers：
   - `prize-pool.ts`：`handleDrawAwarded`（建 Draw，id=drawId）、`handlePrizeClaimed`（建 PrizeClaim，id=`${drawId}-${tier}-${winner}-${logIndex}`，关联 Draw）、`handleDrawManagerSet`（更新单例 ProtocolState id="1"）。
   - `rng-relay.ts`：`handleDrawRequested`（建 DrawRequest，status=pending，drawId 空）、`handleDrawFulfilled`（置 fulfilled + 回填 drawId/randomNumber + loadOrCreate 关联 Draw）、`handleDrawFailed`（置 failed + 记 randomNumber）。
   - `liquidation-pair.ts`：`handleLiquidation`（建 Liquidation，以事件钳制后值为准）。
   - `prize-vault.ts`：`handleDeposit`/`handleWithdraw`（建流水 + 聚合 VaultAccount）、`handleTransfer`（建 ShareTransfer）。
   - `lib/helpers.ts`：id 构造、BigInt 转换、`loadOrCreate`。
6. **codegen + build**：`pnpm subgraph:render`（默认 84532）→ `pnpm subgraph:codegen` → `pnpm subgraph:build`。修到全绿。`.gitignore` 已忽略 `generated/`。
7. **运行时验证（无外部凭据路径）**：若本机有 docker，起本地 graph-node（postgres + ipfs + graph-node，ethereum 指向 anvil 31337，用 `SUBGRAPH_NETWORK=31337` 渲染本清单）→ `pnpm chain && pnpm deploy:local` → 触发 deposit/claim/draw 事件 → `graph create` + `graph deploy --node http://localhost:8020` → GraphQL 查询确认 Draw/PrizeClaim/Deposit 等实体落库。若 docker 不可用，降级为 build 绿 + Studio runbook（标注端到端索引验证待补）。
8. **部署实例**：用户需先在 [The Graph Studio](https://thegraph.com/studio) 创建 subgraph（选 Base Sepolia）拿到 slug（`<account>/<name>`），复制页面上的 **Deploy Key**（32 位 hex），执行 `graph auth <DEPLOY_KEY>`（不入库，写 `~/.graph-cli.json`）。实现时若环境已配置则实跑 `pnpm subgraph:deploy -- <slug>`，否则把命令写入 runbook 交用户执行。
9. **文档同步**：更新 `module-contracts.md §2`（修 DrawRequested 签名、记 ABI 副本链路 + networks.json 副本、补实体表）、`subgraph/ARCHITECTURE.md`（已实现状态 + runbook + BigInt 决策）、`project-status.md`（G4 / P2-3 刷新）。加 CI subgraph job。

### schema 实体（字段）

- **Draw** `id=drawId`：drawId(Int!), winningRandomNumber(BigInt!), drawAmount(BigInt!), timestamp(BigInt!), blockNumber(BigInt!), txHash(Bytes!), claims([PrizeClaim!]! @derivedFrom(field:"draw")), request(DrawRequest)
- **PrizeClaim** `id={drawId}-{tier}-{winner}-{logIndex}`：draw(Draw!), drawId(Int!), tier(Int!), winner(Bytes!), amount(BigInt!), timestamp/block/txHash
- **DrawRequest** `id=requestId`：requestId(BigInt!), drawId(Int 可空), status(String!), randomNumber(BigInt 可空), draw(Draw 可空), requestedAt/fulfilledAt(BigInt 可空)
- **ProtocolState** `id="1"`：drawManager(Bytes!)
- **Liquidation** `id={txHash}-{logIndex}`：sender/receiver(Bytes!), amountIn/amountOut(BigInt!), timestamp/block/txHash
- **Deposit** / **Withdrawal**：caller/owner/receiver(Bytes), assets/shares(BigInt!), timestamp/block/txHash
- **VaultAccount** `id=owner`：owner(Bytes!), totalDeposited/totalWithdrawn(BigInt!), depositCount/withdrawalCount(Int!), lastActive(BigInt!)
- **ShareTransfer** `id={txHash}-{logIndex}`：from/to(Bytes!), value(BigInt!), timestamp/block/txHash

## 依赖与注意事项

- **ABI 单向上游**：`subgraph/abis/*.json` 与 `packages/contracts/src/abis/*.ts` 同源（都从 `contracts/out` 抽 `abi`），禁止手写。`pnpm contracts:abis` 是唯一再生入口；生成物确定性，重跑无 diff = 未漂移；CI 同时 diff 两个目录。
- **地址 SSOT 副本**：`networks.json` 是 `DEPLOYMENTS` 的副本，在 `module-contracts.md` 标注该副本链路，改地址时三处（DEPLOYMENTS / networks.json / 渲染后的 subgraph.yaml，由 CI 校验）同步。
- **AssemblyScript 限制**（graph-ts 0.38）：无原生 bigint，用 `BigInt` 类；`event.params` 字段类型由 codegen 产出；`Bytes`/`Address` 用 `.toHexString()` 拼 id；不能用 `as any`/`JSON`/动态键。
- **网络名**：The Graph 上 Base Sepolia = `base-sepolia`；本地 graph-node 的 ethereum 配置 network 名需与 manifest 一致（31337 用 `mainnet` 映射到 anvil，或在 networks.json 配自定义名）。
- **startBlock**：84532 必须设到部署块附近，否则从 genesis 扫描全链极慢；31337 用 0。
- **Studio 凭证**：deploy key 不入库；`graph auth <DEPLOY_KEY>` 只在本机/CI secret 配置，写 `~/.graph-cli.json`。CI 不做 deploy（只 build 防回归）。

## 验证

1. `pnpm contracts:abis` 后 `git diff --exit-code -- packages/contracts/src/abis subgraph/abis` 无漂移。
2. `SUBGRAPH_NETWORK=84532 pnpm subgraph:build`（prepare → codegen → build）成功，无 AS 编译错误。
3. CI `subgraph` job 绿：`git diff --exit-code -- subgraph/subgraph.yaml` 通过（渲染产物与模板同步）。
4. （无凭据）本地 graph-node 端到端：触发事件后 GraphQL 查询 `{ draws(orderBy:drawId, orderDirection:desc) { drawId drawAmount claims { winner tier amount } } }` 返回与链上事件一致。
5. （有凭据）`graph auth <DEPLOY_KEY>` 后 `pnpm subgraph:deploy -- <slug>` 成功（graph-cli 0.96 默认部署到 Studio），Studio 索引同步到最新块，查询 84532 上 drawId=1 存在。
6. 文档：grep 全仓无 `DrawRequested(requestId, drawId)` 残留；`subgraph/ARCHITECTURE.md` 不再写「空脚手架」。

## 风险与对策

- **Studio 部署需用户 token + slug**：不入库。对策：显式列为依赖项，提供 runbook 并在用户提供后执行；无 token 时用本地 docker graph-node 验证索引正确性作为「实例」证据，或降级为 build 绿 + runbook（端到端索引验证标记待补）。
- **本地 graph-node 依赖 docker / postgres / ipfs**：若环境无 docker，降级为 build 绿 + Studio runbook。
- **startBlock 未知导致索引慢**：实现时用 `cast` 查合约创建块；查不到退化为已知最早事件块前推的保守值。
- **AssemblyScript 编译严格**：逐 handler 修复，保留 codegen 生成的类型，不手改 `generated/`。
- **networks.json 与 DEPLOYMENTS 漂移**：靠 module-contracts.md 标注 + 人工同改；本期不做自动派生（降低复杂度），未来可用 tsx import DEPLOYMENTS 自动生成。
