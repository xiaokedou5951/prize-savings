# subgraph 模块架构

The Graph 索引服务（graph-cli 0.96 + graph-ts 0.38 / AssemblyScript）。把合约事件落成可查询实体，支撑开奖历史、中奖记录、存款/赎回流水、清算明细等跨区块聚合视图。前端当前仍用 viem `getContractEvents` 直读（P2-4 将切换为查 subgraph）。

**事件 → 实体映射契约（冻结）**见 [../docs/architecture/module-contracts.md](../docs/architecture/module-contracts.md) 第 2 节，本模块严格按该表实现。

## 已实现

- **schema**：[schema.graphql](schema.graphql) 定义 9 个实体 —— `Draw` / `PrizeClaim` / `DrawRequest` / `ProtocolState` / `Liquidation` / `Deposit` / `Withdrawal` / `VaultAccount` / `ShareTransfer`。金额一律存 `BigInt!`（token 最小单位整数，避免精度损失），展示侧再按小数位格式化。
- **dataSource**（4 个，见 [subgraph.template.yaml](subgraph.template.yaml)）：PrizePool、RngRelay、LiquidationPair、PrizeVault（PrizeVault 同时是份额 ERC20，覆盖 `Deposit`/`Withdraw`/`Transfer`）。
- **映射**：[src/](src/) 下 `prize-pool.ts` / `rng-relay.ts` / `liquidation-pair.ts` / `prize-vault.ts` + `lib/helpers.ts`（`eventId` = txHash + logIndex）。`DrawRequested` 只带 requestId（drawId 未知），在 `DrawFulfilled` 回填 drawId/randomNumber 并关联 `Draw`。

## 已部署实例（Base Sepolia）

- Studio：<https://thegraph.com/studio/subgraph/prize-savings>
- 查询端点（HTTP）：<https://api.studio.thegraph.com/query/1758189/prize-savings/0.1.0>
- 已验证：从 startBlock=65553079 回扫至链头，draws 1–9 落库、`drawRequests.drawId` 回填正确、`protocolState.drawManager`=RngRelay，无 mapping 错误。P2-4 前端切换到此端点。

## 多网络：模板渲染

`subgraph.yaml` 是**生成产物**（提交入库，CI 校验与模板同步），由 [prepare.mjs](prepare.mjs) 用 mustache 从 [subgraph.template.yaml](subgraph.template.yaml) + [networks.json](networks.json) 渲染：

- 默认渲染 **84532（Base Sepolia）**：`network: base-sepolia`，`startBlock: 65553079`（PrizePool 合约创建块 65553089 前推 10，覆盖构造期 `DrawManagerSet`）。
- 本地 anvil：`SUBGRAPH_NETWORK=31337` → `network: mainnet`，`startBlock: 0`（本地 graph-node 的 ethereum provider 需把 `mainnet` 映射到 anvil RPC）。

`networks.json` 由 `scripts/sync-deployments.mjs generate` 从 `packages/contracts/deployments/<chainId>.json` 生成（见 [module-contracts.md §2](../docs/architecture/module-contracts.md) 副本链路）；本地部署可用 gitignored 的 `networks.local.json` 整套覆盖当前链。改地址只需更新 JSON 清单并重跑 `pnpm contracts:generate`，无需手工同改多处。

## ABI 副本链路

`abis/*.json`（4 个）由 `scripts/gen-abis.mjs` 从 `contracts/out/**.json` 单向抽取 `abi` 数组写出，与 `packages/contracts/src/abis/*.ts` 同源、同命令再生（`pnpm contracts:abis`）。禁止手写。CI 对 `abis/` 做 `git diff --exit-code` 防漂移。

## 命令

```bash
pnpm subgraph:render    # 渲染 subgraph.yaml（默认 84532；SUBGRAPH_NETWORK=31337 切本地）
pnpm subgraph:codegen   # render + graph codegen（生成 AssemblyScript 类型到 generated/，不入库）
pnpm subgraph:build     # render + codegen + graph build（产出 build/*.wasm，不入库）
pnpm subgraph:deploy -- <slug>   # 先 prepare 渲染，再 graph deploy（默认部署到 Studio；需先 graph auth）
```

## 部署 runbook（The Graph Studio）

1. 在 [The Graph Studio](https://thegraph.com/studio) 创建 subgraph，链选 **Base Sepolia**，记下 slug（形如 `<account>/<name>`）。
2. 在 Studio 页面复制 **Deploy Key**（32 位 hex），本地执行 `graph auth <DEPLOY_KEY>`（不入库，仅写 `~/.graph-cli.json`；CI 用 secret 注入）。
3. `pnpm subgraph:deploy -- <slug>` → 先 `prepare` 渲染 84532 清单，再 `graph deploy` 上传到 Studio，从 `startBlock` 开始索引。
4. 索引同步后用 Studio 提供的 GraphQL endpoint 查询：`{ draws(orderBy:drawId, orderDirection:desc) { drawId drawAmount claims { winner tier amount } } }`。

> **本地无凭据端到端验证**（已实测通过，anvil 31337）：
> 1. `anvil --host 0.0.0.0`（必须绑 0.0.0.0，容器经 `host.docker.internal` 访问宿主）→ `pnpm deploy:local` → 用 `cast` 触发存款/清算/开奖事件。
> 2. docker 栈（postgres 须 **C locale**，graph-node 钉 **v0.38.0**——`latest`=0.45 在全新库上不跑迁移会 panic；0.38 迁移通过但校验 locale）：
>    ```bash
>    docker network create prize-graph
>    docker run -d --name postgres --network prize-graph -e POSTGRES_USER=graph -e POSTGRES_PASSWORD=letmein -e POSTGRES_DB=graph postgres:16
>    docker exec postgres psql -U graph -d postgres -c "DROP DATABASE IF EXISTS graph;"
>    docker exec postgres psql -U graph -d postgres -c "CREATE DATABASE graph LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0;"
>    docker run -d --name ipfs --network prize-graph -p 5001:5001 -p 8080:8080 ipfs/kubo:latest
>    docker run -d --name graph-node --network prize-graph -p 8000:8000 -p 8020:8020 \
>      -e postgres_host=postgres -e postgres_user=graph -e postgres_pass=letmein -e postgres_db=graph \
>      -e ipfs=http://ipfs:5001 -e ethereum="mainnet:http://host.docker.internal:8545" \
>      graphprotocol/graph-node:v0.38.0
>    ```
> 3. 渲染 31337 并部署（注意：这会把工作区 `subgraph.yaml` 临时切成 31337，验证完 `pnpm subgraph:render` 恢复 84532）：
>    ```bash
>    cd subgraph
>    SUBGRAPH_NETWORK=31337 node prepare.mjs
>    ./node_modules/.bin/graph create prize-savings --node http://localhost:8020
>    ./node_modules/.bin/graph deploy prize-savings subgraph.yaml --node http://localhost:8020 --ipfs http://localhost:5001
>    ```
> 4. 查询 `http://localhost:8000/subgraphs/name/prize-savings/graphql`，确认 `draws`/`drawRequests`/`liquidations`/`deposits`/`vaultAccounts`/`shareTransfers`/`protocolStates` 均落库。验证完 `pnpm subgraph:render` 恢复 84532 清单。

## 已知约束

- graph-cli 0.96 的事件签名要求 `indexed` 写在类型**前**（`indexed address`，非 `address indexed`），模板已按此格式。
- graph-ts 类型映射：`uint8/uint16` → 原生 `i32`，`uint32` 及以上 → `BigInt`；`uint32` 的 drawId 赋给 schema `Int!` 字段需 `.toI32()`，`uint8` 的 tier 直接赋值。
- `Deposit`/`Withdraw` 事件首参在 ABI 中名为 `sender`（即 msg.sender/caller）。
- graph-cli 0.96 移除了 `--studio` flag：`graph deploy` 不传 `-g/--node` 时默认目标即 Studio（`chooseNodeUrl` 回退到 `https://api.studio.thegraph.com/deploy/`）；`graph auth <32-hex-deploy-key>` 直接写 `~/.graph-cli.json`。旧教程里的 `graph auth --studio` / `graph deploy --studio` 在本版本会报 "Nonexistent flag"。
