# P2-4 前端切换到 subgraph 实现计划（修订版）

> 方向已定：**纯净切换**（不保留 `getContractEvents` 兜底）+ **显式错误透传** + **端点进 `deployments.ts`（SSOT）**。本版替换初版，采纳深度审核结论。

## 仓库研究结论

**当前实现**：[frontend/src/hooks/use-draws.ts](file:///Users/mac/work/2026/web3/prize-savings/frontend/src/hooks/use-draws.ts) 用 viem `getContractEvents` 直读 `PrizePool` 的 `DrawAwarded`/`PrizeClaimed`，前端合并成 `Draw[]`，带 `MAX_LOG_BLOCK_RANGE=49999` 区块范围钳制（`eth_getLogs` 上限，`fromBlock=0` 会报 exceed maximum block range）。此路径在真实链 84532 不可用，仅 anvil/低区块量可用——这正是 P2-4 要消除的。

**subgraph 已就绪（P2-3）**：[schema.graphql](file:///Users/mac/work/2026/web3/prize-savings/subgraph/schema.graphql) 有 `Draw` 实体，`claims: [PrizeClaim!]! @derivedFrom(field:"draw")` 可嵌套查询。Studio runbook 给出可用查询：`{ draws(orderBy:drawId, orderDirection:desc) { drawId drawAmount claims { winner tier amount } } }`。

**消费方（依赖 `useDraws` 返回的 `Draw`/`DrawClaim` 接口）**：
- [draw-list.tsx](file:///Users/mac/work/2026/web3/prize-savings/frontend/src/components/draw-list.tsx) — 历史开奖列表
- [winners-list.tsx](file:///Users/mac/work/2026/web3/prize-savings/frontend/src/components/winners-list.tsx) — 单期中奖者（纯展示，接口不变即无需改）
- [draw/[drawId]/page.tsx](file:///Users/mac/work/2026/web3/prize-savings/frontend/src/app/draw/%5BdrawId%5D/page.tsx) — 单期详情
- [claim-prizes.tsx](file:///Users/mac/work/2026/web3/prize-savings/frontend/src/components/claim-prizes.tsx) — 用 `draw.claims` 判断「已领取」状态

**实证结论（本轮 curl 验证，直接约束实现）**：
- **CORS 通过**：OPTIONS/POST 均返回 `access-control-allow-origin: *`、`allow-headers: content-type`、`allow-methods: POST`。浏览器 `fetch` 直连 Studio 端点无 preflight 阻塞。
- **BigInt 序列化**：`winningRandomNumber`/`drawAmount`/`amount` 返回字符串（如 `"drawAmount":"0"`），须 `BigInt(str)`；`drawId`/`tier` 是 `Int` → number 直接用；`winner` 是 `Bytes!` → `0x` 前缀小写 hex，`claim-prizes` 已用 `toLowerCase()` 比较，兼容。
- **GraphQL errors 时响应体没有 `data` 键**：返回 `{"errors":[...]}`（不是 `data:null`）。故 `queryFn` 必须**先判 `errors` 再取 `body.data?.draws`**，否则抛 `TypeError`。

**技术选型**：不引入 graphql 客户端，用原生 `fetch` POST + 现有 `@tanstack/react-query`，零新依赖。`useDraws` 的 `Draw`/`DrawClaim` 接口保持不变，`winners-list`/`claim-prizes` 零改动；`draw-list`/详情页仅加 `isError` 分支。

## 待改动文件

| 文件 | 改动 |
|------|------|
| `packages/contracts/src/deployments.ts` | `Deployment` 加可选 `subgraphUrl?: string`；`DEPLOYMENTS[31337/84532]` 填端点；`envDeployment()` 加 `subgraphUrl`（读 `NEXT_PUBLIC_SUBGRAPH_URL`）；`getDeployment()` 两分支返回 `subgraphUrl`，且**未知链 missing 校验排除 `subgraphUrl`** |
| `frontend/src/hooks/use-draws.ts` | 重写 `queryFn` 为 fetch GraphQL；`enabled: !!d && !!url`；移除 `usePublicClient`/`getContractEvents`/`MAX_LOG_BLOCK_RANGE`；保留 5s `refetchInterval`；errors 先判再 throw |
| `frontend/src/components/draw-list.tsx` | 解构加 `isError`，错误态显示「加载失败」而非「暂无开奖记录」 |
| `frontend/src/app/draw/[drawId]/page.tsx` | 同上，加 `isError` 分支 |
| `frontend/.env.example` | 加 `NEXT_PUBLIC_SUBGRAPH_URL=`（可选覆盖，注释说明缺省回落 `deployments.ts`） |
| `frontend/ARCHITECTURE.md` | hook 表 `useDraws` 行：`getContractEvents` → `subgraph GraphQL`；「历史数据直读链上事件」注意段更新为「已切换 subgraph」 |
| `docs/architecture/module-contracts.md` | §1 生成链路图补 `SUBGRAPH --> FE`；§2 末尾「当前仍用 getContractEvents…P2-4 将切换」→ 已切换；§4 同步 |
| `docs/project-status.md` | P2-4 标 ✅；§2.1 frontend 完成度说明、§3.2 ⚠️ 注意、§7 P2 表更新 |

**明确不改动**：`subgraph/networks.json`（副本只拷地址/startBlock，`subgraphUrl` 不进它、不需重渲染 `subgraph.yaml`）；`winners-list.tsx`/`claim-prizes.tsx`（接口不变）；合约/subgraph/keeper/CI 逻辑。

## 实现步骤（依赖序）

1. **`deployments.ts` 加端点字段**：
   - `Deployment` 接口尾部加 `subgraphUrl?: string;`（注释「该链 subgraph 查询端点，前端历史数据用」）。
   - `DEPLOYMENTS` 两链各加：31337 → `http://localhost:8000/subgraphs/name/prize-savings/graphql`；84532 → `https://api.studio.thegraph.com/query/1758189/prize-savings/0.1.0`。
   - `envDeployment()` 返回对象加 `subgraphUrl: process.env.NEXT_PUBLIC_SUBGRAPH_URL || undefined`（静态字面量访问，确保 Next 内联）。
   - `getDeployment()` 已知链分支：`subgraphUrl: env.subgraphUrl ?? base.subgraphUrl`；未知链分支：`subgraphUrl: env.subgraphUrl`；未知链的 `missing` 过滤改为排除 `chainId` 与 `subgraphUrl`（后者非必填）。
2. **重写 `use-draws.ts`**（纯净切换）：
   - 保留 `DrawClaim`/`Draw` interface 原样。
   - `const d = useDeployment(); const url = d?.subgraphUrl;`（`d` 为 undefined 即零地址/未配置守卫生效，不发请求）。
   - `queryKey: ["draws", url, d?.prizePool]`。
   - `queryFn` 硬性写法（空安全顺序）：
     ```ts
     const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
       body: JSON.stringify({ query }) });
     const body = await res.json();
     if (!res.ok || body.errors) throw new Error(body.errors?.[0]?.message ?? "subgraph error");
     const rows = body.data?.draws ?? [];   // 必须 ?.，errors 时 data 键整体缺失
     ```
   - 映射：`drawId`/`tier` 直接用 number；`winningRandomNumber`/`drawAmount`/`amount` 经 `BigInt()`；`winner` 断言 `` `0x${string}` ``；客户端再 `sort` 兜底倒序。
   - GraphQL query 内嵌 `first: 1000`（注释：subgraph 默认 100，超出需 skip 分页，MVP 千期足够；与旧 49999 区块上限对等）。
   - `enabled: !!d && !!url`；`refetchInterval: 5000` 保留。
3. **消费方加错误分支**：`draw-list.tsx` 与 `draw/[drawId]/page.tsx` 解构 `isError`，`isError` 时渲染「开奖数据加载失败，请稍后重试」（区别于空数据的「暂无开奖记录」）。
4. **`.env.example`**：追加 `NEXT_PUBLIC_SUBGRAPH_URL=` 与注释。
5. **同步文档**：`frontend/ARCHITECTURE.md`、`docs/architecture/module-contracts.md`（含 §1 图）、`docs/project-status.md`（P2-4 完成）。

## 依赖与考虑

- **SSOT 单源**：端点随 `Deployment` 走 `getDeployment` + env 覆盖，与地址同源；不再新建 `frontend/src/lib/subgraph.ts`，避免端点三处漂移。
- **`networks.json` 不受影响**：它是 subgraph 部署用的地址/startBlock 副本，不含查询 URL，`subgraphUrl` 不进它、不触发 `subgraph.yaml` 重渲染。
- **keeper 无破坏**：`Deployment` 加的是可选字段，keeper 只读地址不读 `subgraphUrl`；`keeper:build`（tsc）仍需跑一遍确认类型通过。
- **本地 anvil 回归（已接受）**：纯净切换后，本地仅 `anvil` 无 graph-node 时，开奖历史/可领取列表为空且进入 error 态（显式显示「加载失败」）。写操作不受影响。本地要看历史需按 [subgraph/ARCHITECTURE.md](file:///Users/mac/work/2026/web3/prize-savings/subgraph/ARCHITECTURE.md) runbook 起 docker 栈，或设 `NEXT_PUBLIC_CHAIN_ID=84532` 直连 Studio。
- **索引延迟 → 「已领取」时序**：claim 后 subgraph 需数秒~数十秒索引，`claim-prizes` 会短暂仍显示「可领取」，用户重复点击由合约 `claimPrize` revert 防重。属固有代价，代码注释说明。
- **错误透传而非兜底**：subgraph 失败进入 react-query error 态（`useDraws` 已暴露 `error`/`isError`），消费方显式提示，不静默吞错、不回退链上直读（真实链直读本就超限失败）。

## 验证

1. **`pnpm frontend:build`**（主门禁，CI frontend job 同命令）：Next 生产构建 + TS strict 通过。
2. **`pnpm keeper:build`**：确认 `deployments.ts` 加可选字段后 keeper 类型仍通过。
3. **curl 复核查询形状**（已实测，实施后可复跑作冒烟）：
   ```bash
   curl -s -X POST https://api.studio.thegraph.com/query/1758189/prize-savings/0.1.0 \
     -H 'Content-Type: application/json' \
     -d '{"query":"{ draws(orderBy:drawId, orderDirection:desc, first:3) { drawId winningRandomNumber drawAmount claims { winner tier amount } } }"}'
   ```
4. 静态确认：`use-draws.ts` 无未用导入（`usePublicClient` 移除）；`getContractEvents`/`MAX_LOG_BLOCK_RANGE` 已清除。
5. 不在本次范围：合约测试（`forge test`）、subgraph 构建（无相关改动）。

## 风险与处理

| 风险 | 处理 |
|------|------|
| GraphQL errors 时 `data` 缺失 → 抛 TypeError | `queryFn` 先判 `body.errors`，`body.data?.draws ?? []`（硬性要求，见步骤 2） |
| 本地 anvil 开奖历史空白 | 已接受（方向决策）；显式 error 提示 + 文档注明起 graph-node 或连 84532 |
| 超过 `first:1000` 期截断 | MVP 远未达；注释标注，后续需要时加 `skip` 分页 |
| 端点写死 vs SSOT 漂移 | 端点进 `deployments.ts`，随 `getDeployment`/env 覆盖单源维护 |
| keeper 受 `Deployment` 变更影响 | 可选字段无破坏；`keeper:build` 验证兜底 |
