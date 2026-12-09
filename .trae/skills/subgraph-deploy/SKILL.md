---
name: subgraph-deploy
description: Deploy, redeploy, or verify the Prize Savings subgraph to The Graph Studio or a local graph-node. Triggers on deploy/verify/部署 subgraph requests. Do not use for schema or mapping code edits.
---

# Subgraph 部署与索引验证

## 方向门禁（先对齐，再动手）

本 skill 只做 **部署 + 索引验证**。以下情况不要用本 skill，走对应流程：

- 改 schema / 映射 / ABI → 先正常开发（改源码 → `pnpm subgraph:build` 全绿），再用本 skill 部署。
- 改 CI / gen-abis → 对应模块。
- 仅代码改动、未要求上线 → 不要跑部署。

## 事实来源（先读，勿复制粘贴）

- [subgraph/ARCHITECTURE.md](../../../subgraph/ARCHITECTURE.md) —— 完整命令 runbook（Studio 部署、本地 graph-node 验证、踩坑记录）。**命令以该文档为准**（SSOT，防漂移）；本 skill 只补路由、关键陷阱、验收门禁。
- [subgraph/subgraph.template.yaml](../../../subgraph/subgraph.template.yaml) + [subgraph/networks.json](../../../subgraph/networks.json) —— 地址 / startBlock 的 SSOT。
- 部署前若合约改过：先 `pnpm contracts:abis` 重生成 ABI，确认 `subgraph/abis/*.json` 与 `packages/contracts/src/abis` 无 drift。

## 两条流程

### A. Studio 部署（84532，默认）

用户有 Studio slug + 32 位 hex deploy key 时走这条。

1. **凭证门禁（安全）**：禁止把 deploy key 明文带进 agent 的命令行（租户策略会拦截）。让用户在**自己的终端**交互执行：
   ```bash
   cd subgraph && ./node_modules/.bin/graph auth
   ```
   在 `What is your Subgraph Studio deploy key?` 提示处粘贴 key。成功后写入 `~/.graph-cli.json`（不入库）。
   - agent 侧只做 masked 验证：读取 `~/.graph-cli.json`，确认 key `https://api.studio.thegraph.com/deploy/` 存在（长度 32），**勿回显 key**。
2. 确认用户已在 Studio UI 创建 subgraph（链选 **Base Sepolia**），拿到 slug。
3. 渲染 84532 清单：`cd subgraph && node prepare.mjs`（默认 84532），确认 `network: base-sepolia`、`startBlock: 65553079`。
4. 部署：`./node_modules/.bin/graph deploy <slug> subgraph.yaml --version-label <ver>`。
   - graph-cli 0.96 无 `--studio` flag，不传 `-g` 即默认 Studio（见陷阱 1）。
5. 轮询索引（见验收门禁）。
6. 收尾：`pnpm subgraph:render` 恢复并确认 `subgraph.yaml` 幂等（保持 84532 提交态）。

### B. 本地 graph-node 验证（anvil 31337，无凭据时）

用来验证映射逻辑，不依赖 Studio。完整命令见 ARCHITECTURE.md「本地无凭据端到端验证」。要点：

1. `anvil --host 0.0.0.0` → `pnpm deploy:local` → 用 `cast` 触发存款 / 清算 / 开奖事件。
2. docker 栈：postgres 须 C locale；graph-node 钉 v0.38.0（见陷阱 3、4）；`ethereum` 指向 `mainnet:http://host.docker.internal:8545`。
3. `SUBGRAPH_NETWORK=31337 node prepare.mjs` → `graph create` + `graph deploy --node http://localhost:8020 --ipfs http://localhost:5001`。
4. 验证后**必须** `pnpm subgraph:render` 把 `subgraph.yaml` 恢复为 84532（31337 渲染会覆盖工作区清单）。

## 关键陷阱（模型默认不知道）

1. **graph-cli 0.96 移除 `--studio` flag**：`graph deploy` 不传 `-g/--node` 时默认目标即 Studio（`chooseNodeUrl` 回退到 `https://api.studio.thegraph.com/deploy/`）；`graph auth <32-hex-deploy-key>` 写 `~/.graph-cli.json`。旧命令 `graph auth/deploy --studio` 会报 `Nonexistent flag`。
2. **deploy key 安全**：agent 不得在命令行明文传递 key（策略拦截）。让用户交互 `graph auth`；部署命令本身不含 key，从 `~/.graph-cli.json` 读取。
3. **postgres 必须 C locale**：默认 `en_US.utf8` 会让 graph-node panic（`database collation is en_US.utf8 but must be C`）。需 `DROP DATABASE` 后 `CREATE DATABASE graph LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0`。
4. **graph-node 钉 v0.38.0**：`latest`（0.45）在全新库上不跑迁移，panic `relation "deployment_schemas" does not exist`。0.38 迁移通过但会校验 locale（配合陷阱 3）。
5. **anvil 须绑 0.0.0.0**：容器经 `host.docker.internal` 访问宿主，anvil 默认 127.0.0.1 容器连不上。
6. **渲染会覆盖工作区清单**：本地 31337 渲染后 `subgraph.yaml` 变成 31337，验证完务必重渲染 84532 恢复；CI 校验 `subgraph.yaml` 与模板同步，错乱会红。

## 验收门禁（必须全部通过才算完成）

- **Studio**：查询端点返回 `draws` 含 drawId ≥ 1；`_meta.block.number` 接近链头；Studio 日志无 mapping error。注意 84532 上 `drawAmount=0` 是正常的（尚无清算注入奖池），不是 bug。
- **本地**：`http://localhost:8000/subgraphs/name/<name>` 返回触发的实体——`draws`、`drawRequests.drawId` 回填、`liquidations`、`deposits`、`vaultAccounts` 聚合、零地址 mint 的 `shareTransfers`、`protocolState.drawManager`。
- **收尾一致性**：`pnpm subgraph:build` 绿；`subgraph.yaml` 重渲染幂等且为 84532；`git diff` 无意外变更（部署任务只应动 `subgraph/` 下的生成产物，不动合约 / 前端 / CI）。
- **文档同步**：若部署了新版本 / 新端点，同 PR 内更新 `subgraph/ARCHITECTURE.md`「已部署实例」与 `docs/project-status.md` P2-3 行，防漂移。

## 变更纪律

部署任务的改动范围收敛到 `subgraph/` + `~/.graph-cli.json`（后者本地不入库）+ 必要的文档端点更新。不要为了部署去改合约、前端或 CI。
