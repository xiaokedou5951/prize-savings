# 部署地址清单自动生成与整套本地覆盖改造

## Summary

将合约地址的事实源从 `deployments.ts` 中的手写常量和 9 个 `NEXT_PUBLIC_*` 环境变量，迁移为按 chainId 维护的完整 JSON 部署清单。部署脚本从 Foundry `run-latest.json` 自动提取地址，生成 SDK 使用的 TypeScript 映射和 subgraph 的 `networks.json`。

本地部署使用 gitignored 的 `<chainId>.local.json` **整套替换**正式清单，不再逐字段覆盖，也不再把合约地址写入 `frontend/.env.local`。

## Current State Analysis

- `packages/contracts/src/deployments.ts` 手写 31337、84532 两组地址，同时允许 `NEXT_PUBLIC_*` 逐字段覆盖；只覆盖部分字段时可能混用不同批次的合约。
- `scripts/deploy-local.sh`、`deploy-testnet.sh`、`deploy-mainnet.sh` 都从部署 stdout grep 地址，再用 `sed` 写入 `frontend/.env.local`，逻辑重复且依赖日志格式。
- Foundry 已生成 `contracts/broadcast/Deploy.s.sol/<chainId>/run-latest.json`，其中包含交易类型、合约名、地址、构造参数、交易 hash 和回执块高；但 `broadcast/` 整体被 gitignore，不能作为团队共享事实源。
- `subgraph/networks.json` 又维护了 `prizePool`、`rngRelay`、`liquidationPair`、`prizeVault` 四个地址及 `network/startBlock`，目前依靠人工同步。
- `packages/contracts/tsconfig.json` 使用 `rootDir: "src"` 且未启用 `resolveJsonModule`，因此从 `src` 外直接导入 JSON 不顺；生成 `src` 内的 TS 映射最稳妥。
- 已存在未跟踪的 `packages/contracts/src/generated/deployments.ts`，但它引用尚不存在的 `../deployment-types`，也没有生成脚本；本次由正式生成器接管，不手工维护该文件。
- `getDeployment()` 的直接调用方只有 `frontend/src/hooks/use-deployment.ts` 和 `keeper/src/clients.ts`，保留函数签名即可控制改动范围。
- 现有 8453 broadcast 是较早的 Mock 部署，不能据此新增正式主网清单；本次只迁移已确认的 31337 和 84532。

## Decisions

1. 正式清单提交 Git：`packages/contracts/deployments/<chainId>.json`。
2. 本地清单不提交：`packages/contracts/deployments/<chainId>.local.json`；同一 chainId 存在时整条记录替换正式记录，不做字段级 merge。
3. 移除全部部署地址 env，包括 `NEXT_PUBLIC_SUBGRAPH_URL`；`NEXT_PUBLIC_CHAIN_ID`、`NEXT_PUBLIC_RPC_URL`、`NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` 保持不变。
4. 生成的 `src/generated/deployments.ts` 不入库，避免本地地址污染 Git；`pnpm install` 后的 root `postinstall` 和部署后的 ingest 会自动生成。
5. `subgraph/networks.json` 只由正式清单生成并提交；本地清单生成 `subgraph/networks.local.json`，由 `prepare.mjs` 在渲染时整套覆盖对应 chain。
6. 不新增 8453 正式记录。主网真实部署成功后由 `deploy-mainnet.sh` 自动生成；`subgraphUrl` 可在 Graph 端点确定后手工补入 JSON 并重新生成。
7. 不修改 Solidity、部署顺序、ABI、合约构造函数和 subgraph mapping。

## Proposed Changes

### 1. 建立部署清单 schema 与初始记录

新增：

- `packages/contracts/deployments/31337.json`
- `packages/contracts/deployments/84532.json`

每条记录包含：

```json
{
  "chainId": 84532,
  "network": "base-sepolia",
  "startBlock": 65553079,
  "subgraphUrl": "https://api.studio.thegraph.com/query/1758189/prize-savings/0.1.0",
  "usdc": "0x...",
  "prizeToken": "0x...",
  "yieldVault": "0x...",
  "twabController": "0x...",
  "prizePool": "0x...",
  "rngRelay": "0x...",
  "vrfCoordinator": "0x...",
  "prizeVault": "0x...",
  "liquidationPair": "0x..."
}
```

- 9 个地址字段全部必填并校验 `^0x[0-9a-fA-F]{40}$`。
- `network`、`startBlock` 用于生成 subgraph 配置；31337 分别为 `mainnet`、`0`，84532 沿用现有 `base-sepolia`、`65553079`。
- `subgraphUrl` 保持可选。
- 地址和 URL 从当前 `deployments.ts` 原样迁移，不重新取值、不填占位地址。

### 2. 新增同步脚本

新增 `scripts/sync-deployments.mjs`，仅使用 Node 内置模块，提供两个子命令：

```bash
node scripts/sync-deployments.mjs generate
node scripts/sync-deployments.mjs ingest <chainId> [--local] [--broadcast <path>] [--network <name>] [--shell] [--dry-run]
```

`ingest` 行为：

1. 默认读取 `contracts/broadcast/Deploy.s.sol/<chainId>/run-latest.json`，校验顶层 `chain` 与传入 chainId 一致。
2. 只接受成功的 CREATE 回执，通过交易和构造参数交叉解析，不依赖 stdout 或部署序号：
   - `PrizePool` 创建交易：`prizePool = contractAddress`，`prizeToken = arguments[0]`，`twabController = arguments[1]`。
   - `RngRelay` 创建交易：`rngRelay = contractAddress`，`vrfCoordinator = arguments[0]`，并校验 `arguments[1]` 指向 PrizePool。
   - 具有 6 个构造参数且 `arguments[2]` 指向 TWAB 的 `PrizeVault`：`prizeVault = contractAddress`，`usdc = arguments[0]`，`yieldVault = arguments[1]`。
   - 具有 7 个构造参数、`arguments[2]` 指向 PrizeVault、`arguments[6]` 指向 PrizePool 的 LiquidationPair 交易：`liquidationPair = contractAddress`。不依赖该交易在不同 broadcast 中可能不一致的 `contractName`。
3. 校验所有地址存在、格式正确及上述构造参数关联；任何缺失或歧义都失败，不写半套配置。
4. 元数据处理：
   - 新记录的 `network` 依次取 `--network`、已有记录、内置映射 `31337=mainnet`、`84532=base-sepolia`、`8453=base`；未知链缺少 network 时明确报错。
   - 新记录的 `startBlock` 取 PrizePool/RngRelay/PrizeVault/LiquidationPair 成功部署回执中的最小十六进制块高；31337 新记录若由 ingest 创建也使用该推导值。
   - 更新已有记录时保留 `subgraphUrl`；`startBlock` 取“已有值与新推导块高的较小值”，避免重新部署后向前跳过事件，也兼容本地链重置。
   - local 记录首次创建且 formal 同链记录存在时，继承其 `network`、`startBlock`、`subgraphUrl`。
5. `--local` 写入 `<chainId>.local.json`，否则写入 `<chainId>.json`。
6. 写入后自动执行一次 `generate`。`--shell` 仅向 stdout 输出经过地址校验的 shell 赋值，日志走 stderr，供部署脚本 `eval`；`--dry-run` 只打印解析结果，不写文件。

`generate` 行为：

1. 读取所有正式 `<chainId>.json`，再读取所有 `*.local.json`；校验文件名 chainId 与内容一致、每条记录 9 个地址完整。
2. local 记录按 chainId 整条替换 formal 记录，不逐字段合并。
3. 生成 `packages/contracts/src/generated/deployments.ts`，只导出运行时需要的 `GENERATED_DEPLOYMENTS`；映射仅含 `chainId`、9 个地址和可选 `subgraphUrl`，按 chainId 排序，并带“自动生成，禁止手改”头注释。
4. 从**正式记录**生成 `subgraph/networks.json`，保持现有结构：顶层 chainId，字段为 `network/startBlock/prizePool/rngRelay/liquidationPair/prizeVault`。
5. 从 local 记录生成同结构的 `subgraph/networks.local.json`；没有 local 记录时写 `{}`。
6. 输出发生变更的文件摘要；所有 JSON 使用 2 空格和末尾换行。

### 3. 调整共享 SDK

新增 `packages/contracts/src/deployment-types.ts`：

- 放置当前 `Deployment` interface，字段不变。

修改 `packages/contracts/src/deployments.ts`：

- 删除手写 `DEPLOYMENTS` 常量、`envAddress()`、`envDeployment()` 和所有 `process.env.NEXT_PUBLIC_*` 读取。
- 从 `./deployment-types` 导出 `Deployment` 类型。
- 从 `./generated/deployments` 导入 `GENERATED_DEPLOYMENTS`。
- 保留 `DEPLOYMENTS = GENERATED_DEPLOYMENTS` 作为兼容导出。
- `getDeployment(chainId)` 只查生成后的完整映射；找不到时抛出包含 chainId 和 `pnpm contracts:generate` / 清单路径提示的错误。
- 找到时返回浅拷贝，避免调用方修改全局映射。

修改 `packages/contracts/src/index.ts`：

- 保持 `DEPLOYMENTS`、`getDeployment`、`Deployment` 的现有导出方式。

修改 `packages/contracts/package.json`：

- 增加 `"generate": "node ../../scripts/sync-deployments.mjs generate"`。
- `build` 先执行 generate，再运行现有 `tsc --noEmit`，避免干净检出时缺少生成文件。

### 4. 调整部署脚本与环境模板

修改 `scripts/deploy-local.sh`：

- forge 成功后调用 `sync-deployments.mjs ingest 31337 --local --shell`，用其输出设置后续 VRF、校验和日志所需变量，不再 grep 9 个地址。
- 不再向 `frontend/.env.local` 写任何合约地址；仅保留/设置 `NEXT_PUBLIC_CHAIN_ID=31337`，继续保留已有 WalletConnect Project ID。
- 其余 anvil、VRF 订阅和流程不变。

修改 `scripts/deploy-testnet.sh`：

- 同样改用 structured broadcast ingest，写入正式 `84532.json`，`--shell` 提供后续脚本变量。
- 仅设置 `NEXT_PUBLIC_CHAIN_ID=84532`，删除地址和 `NEXT_PUBLIC_SUBGRAPH_URL` 写入。
- 保留现有 WalletConnect Project ID 处理和部署后提示。

修改 `scripts/deploy-mainnet.sh`：

- 非 DRY_RUN 的真实部署成功后调用 ingest，写入正式 `8453.json`；用 `--shell` 替代地址 grep。
- DRY_RUN 不读取 broadcast、不写清单或 env。
- 仅设置 `NEXT_PUBLIC_CHAIN_ID=8453`；主网安全检查、验证步骤和其他提示不变。

修改根 `package.json`：

- 增加 `"contracts:generate": "pnpm --filter @prize-savings/contracts generate"`。
- 增加 root `postinstall: "pnpm contracts:generate"`，保证干净安装后 IDE、前端和 keeper 可解析生成文件。
- 现有 `contracts:build` 仍是 Forge 构建，不改变其含义。

修改 `frontend/.env.example` 和当前本地 `frontend/.env.local`：

- 删除 9 个地址变量及 `NEXT_PUBLIC_SUBGRAPH_URL`。
- 注释改为说明地址来自 `packages/contracts/deployments/`，本地整链覆盖使用 `<chainId>.local.json`。
- `.env.local` 保留现有 WalletConnect、chainId、RPC 值。

修改 `.gitignore`：

```gitignore
packages/contracts/deployments/*.local.json
packages/contracts/src/generated/deployments.ts
subgraph/networks.local.json
```

### 5. 本地 subgraph 覆盖

修改 `subgraph/prepare.mjs`：

- 读取正式 `networks.json` 后，若 gitignored 的 `networks.local.json` 存在且包含当前 `SUBGRAPH_NETWORK`，用该 chain 的完整 local 配置替换正式配置。
- 日志明确显示当前使用 `local deployment override`。
- 不改变 Mustache 模板、默认网络和 `subgraph.yaml` 输出格式。

### 6. CI 与现行文档同步

修改 `.github/workflows/ci.yml` 的 subgraph job：

- 在 build 前显式执行 `pnpm contracts:generate`。
- 校验生成的 `subgraph/networks.json` 无 diff，并继续校验渲染后的 `subgraph.yaml` 无 diff。

更新现行文档，不回改 `.trae/documents` 中的历史计划或历史测试状态：

- `docs/architecture/module-contracts.md`：地址 SSOT 改为“正式 JSON + local 整链覆盖 → 生成 TS”；更新 subgraph 副本链路和 `subgraphUrl` 不再支持 env 覆盖的说明。
- `docs/architecture/deployment.md`：更新 local/testnet/mainnet 部署后自动生成清单、`.env.local` 只选链、主网不再手工回填 9 个地址、subgraph 元数据同步方式。
- `subgraph/ARCHITECTURE.md`、`frontend/ARCHITECTURE.md`：删除“三处人工同步”和 `NEXT_PUBLIC_SUBGRAPH_URL` 的旧描述。
- `packages/contracts/README.md`：更新清单、生成命令、local 覆盖和未知链错误说明。
- `docs/audit/scope.md`：如仍指向手写地址表，改为指向 `packages/contracts/deployments/` 与 `getDeployment()`。

## Verification

1. 运行 `pnpm contracts:generate`，确认：
   - `src/generated/deployments.ts` 可被 TypeScript 解析；
   - 31337、84532 的 9 个地址和 subgraphUrl 与改造前一致；
   - `subgraph/networks.json` 的地址、network、startBlock 与改造前一致，仅允许确定性的键排序变化。
2. 利用本地已有的 31337、84532 `run-latest.json` 分别执行 `ingest ... --dry-run --shell`，确认构造参数提取出的 9 个地址与现有清单完全一致；不采用 8453 旧 broadcast 生成正式记录。
3. 运行 `pnpm --filter @prize-savings/contracts build`，验证生成文件和 NodeNext 类型。
4. 运行 `pnpm frontend:build`、`pnpm keeper:build`，确认两个调用方无需改动即可通过。
5. 运行 `pnpm subgraph:build`，再运行 `SUBGRAPH_NETWORK=84532 pnpm subgraph:render`，确认 `subgraph/subgraph.yaml` 无意外 diff、`networks.json` 与清单一致。
6. 用 `tsx` 或构建后的模块断言：`getDeployment(31337/84532)` 返回完整记录；不存在的 chainId 抛出明确错误；local 文件存在时整条替换，删除后恢复正式记录。验证产生的临时 local 文件和 `networks.local.json` 最终清理或保持为空 `{}`。
7. 搜索现行代码和 env 模板，确认不再读取或要求 9 个 `NEXT_PUBLIC_*` 地址变量及 `NEXT_PUBLIC_SUBGRAPH_URL`；历史计划文档中的旧名称不改。
8. 不运行 Solidity 测试：本次不修改合约。若实施中意外触碰 `contracts/src` 或部署脚本以外的 Solidity 文件，则必须补跑 `pnpm contracts:test`。
