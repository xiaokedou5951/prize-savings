# P2-1 keeper 清算循环 实现计划

> 范围：实现 keeper 的**收益清算循环**（无许可）。开奖循环（`RngRelay.requestDraw`）属 P2-2，本计划不实现，但 runner 结构为后续接入 draw job 预留。
> 对应 [project-status.md](../../docs/project-status.md) P2-1，关闭缺口 G2 的第一部分。
>
> **审查修订（2026-12-04）**：补查发现并修复了一个关键运行时缺口——`@prize-savings/contracts` 的 `main` 指向 `src/index.ts`（TS 源码），`tsc` 类型检查能过但 `node dist/*.js` **运行时无法加载 `.ts`**（`ERR_MODULE_NOT_FOUND`），而 CI 只跑 `tsc` 不会拦住。已在 `/tmp` 隔离环境实证：① 仓库 tsc（NodeNext + `@types/node`）import SDK 源码**类型检查 0 error**；② `node` 直接 import 失败；③ `tsx` 静态 import 成功执行 `getDeployment`。据此确定 keeper **运行时走 tsx**（tsx 移到 `dependencies`、`start` 改 `tsx src/index.ts`、tsconfig 设 `noEmit` 纯类型检查）。详见下文「运行时解析」与「Risks」。

## Repository Research

### 现状

- `keeper/src/index.ts` 是空 `main()`（no-op 脚手架）。`keeper/package.json` 依赖只有 `dotenv` + `viem`，**未声明** `@prize-savings/contracts` workspace 依赖；`keeper/.env.example` 只有 `RPC_URL` / `PRIVATE_KEY`。
- `@prize-savings/contracts`（`packages/contracts`）导出 `getDeployment(chainId)` / `DEPLOYMENTS` / `Deployment` 类型，以及 `liquidationPairAbi`、`erc20Abi`、`prizeVaultAbi` 等。其 `package.json` 的 `main`/`types` 指向 `src/index.ts`（TS 源码，无需预构建）。`DEPLOYMENTS` 已登记 31337（anvil）与 84532（Base Sepolia，P1 回填）。
- CI（`.github/workflows/ci.yml`）的 keeper job 执行 `pnpm install --frozen-lockfile` → `pnpm keeper:build`（`tsc -p tsconfig.json`，strict）。因此新增 workspace 依赖必须同步更新 `pnpm-lock.yaml`。

### 运行时解析（关键，审查补查）

`@prize-savings/contracts` 的 `package.json` 把 `main`/`types` 都指向 `src/index.ts`（TS 源码，无 `exports` 字段）。前端靠 Next.js 的 `transpilePackages` 在构建时转译这份源码，所以前端不需要 SDK 的 `dist`。但 keeper 是独立 Node 进程：

- **类型检查 OK**：`tsc`（`moduleResolution: NodeNext` + 项目自带 `@types/node`）会跟随包的 `types` 字段把 SDK 源码拉进程序做类型检查。已在隔离环境用仓库 tsc 实测 import SDK → **0 error**（SDK 内部无扩展名相对导入 `./abis/Erc20` 在 NodeNext 下不报错）。
- **`node` 运行时 FAIL**：`node dist/index.js` 解析 `@prize-savings/contracts` → `main: src/index.ts` → Node 原生不识别 `.ts` → `ERR_MODULE_NOT_FOUND`。CI 只跑 `tsc`（不执行产物），**不会发现此问题**，会在部署/运行时才暴露。
- **选定方案：keeper 运行时走 `tsx`**（仓库已有 `tsx` devDep，实测静态 import SDK 成功执行 `getDeployment`）。把 `tsx` 从 `devDependencies` 移到 `dependencies`（保证 `--prod` 安装可用），`start` 脚本改为 `tsx src/index.ts`；`tsconfig.json` 设 `noEmit: true`，让 `keeper:build` 退化为纯类型检查门（不再产出无法运行的 `dist`）。`dev` 脚本本就是 `tsx watch`，不变。
- **为何不改 SDK `main`→`dist`**：那会要求 CI 先构建 SDK 才能让前端/keeper 解析到产物，波及现有前端流水线（前端当前靠 `transpilePackages` 消费源码，`dist` 是 gitignore 的本地产物，干净检出不存在）。tsx 方案只动 keeper，风险最小。

### 合约交互面（清算）

来源：[`contracts/src/interfaces/ILiquidationPair.sol`](../../contracts/src/interfaces/ILiquidationPair.sol)、[`LiquidationPair.sol`](../../contracts/src/LiquidationPair/LiquidationPair.sol)、[module-contracts.md §3](../../docs/architecture/module-contracts.md)。

- `LiquidationPair.liquidatableBalanceOf() → uint256`：当前可清算 yield（底层资产，USDC 6 位）。
- `LiquidationPair.computeExactAmountIn(amountOut) → uint256`：按当前荷兰拍线性降价 + 小数位归一化，算出买入 `amountOut` 需支付的奖币数。
- `LiquidationPair.swapExactAmountOut(amountOut, receiver) → amountIn`：奖币 `transferFrom(msg.sender → prizePool)`，yield 经 `PrizeVault.transferTokensOut` 给 `receiver`。合约内部已做**上钳**（请求量 > 可清算余额时截断）与**零值短路**（余额 0 直接返回 0，不抛事件）。
- `Liquidation` 事件（sender, receiver, amountIn, amountOut）携带的是**钳制后**实际成交值。
- 资金前提：清算者（keeper）必须**持有奖币**并已 `approve(pair, ≥ amountIn)`；还需 ETH 付 gas。
- 幂等性：重复清算在链上受余额/价格约束自然成立；机器人侧需防止同一笔 yield 被并发重复提交（in-flight 锁）。

### 奖币资金来源（运营前提，非代码）

当前 84532 部署的奖币是公开可 `mint` 的 `MockERC20`（`PRIZE_TOKEN_ADDRESS` 未设置时回退，见 `Deploy.s.sol`）。keeper 代码**不自动 mint**（mint 是 mock 行为，非协议逻辑，主网奖币不可 mint）。运营侧给 keeper 钱包充值奖币即可：`cast send $PRIZE_TOKEN "mint(address,uint256)" $KEEPER <amt>`。keeper 检测到奖币余额不足时记录并跳过，不 revert 崩溃。

## Files and Modules

- `keeper/package.json`：`dependencies` 新增 `"@prize-savings/contracts": "workspace:*"`；把 `tsx` 从 `devDependencies` 移到 `dependencies`（运行时加载器）；`scripts.start` 由 `node dist/index.js` 改为 `tsx src/index.ts`。
- `keeper/tsconfig.json`：新增 `"noEmit": true`——`keeper:build` 变为纯类型检查门（运行时走 tsx，不再产出不可执行的 `dist`）。
- `pnpm-lock.yaml`：由 `pnpm install` 更新（不手改，必须提交以满足 CI `--frozen-lockfile`）。
- `keeper/.env.example`：补 `LIQUIDATION_POLL_INTERVAL_MS`、`LIQUIDATION_MAX_AMOUNT_OUT`、`LIQUIDATION_DRY_RUN`，并加注奖币/gas 资金前提。
- `keeper/src/config.ts`（新建）：解析 + 校验 env（`RPC_URL`、`PRIVATE_KEY` 必填；轮询间隔/封顶/干跑可选），缺必填抛错退出；私钥不入日志。
- `keeper/src/clients.ts`（新建）：由 `RPC_URL` 建 viem `publicClient`，启动时 `getChainId()` 推导链 → `getDeployment(chainId)` 取地址；由 `PRIVATE_KEY` 建 `walletClient`（与 publicClient 同链）；导出 `keeperAddress`。
- `keeper/src/retry.ts`（新建）：通用异步重试（指数退避 + 最大次数），捕获 RPC 抖动 / 非致命错误；可复用于后续 draw job。
- `keeper/src/liquidation.ts`（新建）：清算 job——读 `liquidatableBalanceOf`，>0 时算 amountOut（全额或 env 封顶）、查奖币 `balanceOf`/`allowance`、不足则 `approve`（精确到本次 amountIn）、`swapExactAmountOut`、等 receipt、解析 `Liquidation` 事件并记日志；`LIQUIDATION_DRY_RUN` 时只打日志不发交易。
- `keeper/src/index.ts`（重写）：runner——加载配置/客户端，启动定时轮询；in-flight 锁防重入（上一笔未完成则跳过本 tick）；等 receipt 超时释放锁；捕获 `SIGINT`/`SIGTERM` 优雅退出。draw job 留 TODO 注释占位（P2-2）。
- `keeper/ARCHITECTURE.md`：从「no-op 脚手架」更新为「清算循环已实现」，描述轮询/重试/幂等/资金前提。
- `docs/architecture/module-contracts.md` §3：同步「keeper 目前是 no-op」为「清算循环已实现（P2-1），开奖循环待 P2-2」。
- `docs/project-status.md`（实现后）：keeper 完成度 ~5%→~45%，P2-1 标 ✅，G2 注明清算部分已完成。

## Implementation Steps

1. **接入 SDK 依赖 + 运行时方案**：在 `keeper/package.json` 的 `dependencies` 加 `"@prize-savings/contracts": "workspace:*"`；把 `tsx` 从 `devDependencies` 移到 `dependencies`；`scripts.start` 改为 `tsx src/index.ts`；`keeper/tsconfig.json` 加 `"noEmit": true`。在仓库根执行 `pnpm install` 生成 workspace 软链并更新 `pnpm-lock.yaml`（CI 用 `--frozen-lockfile`，锁文件必须同步提交）。**先做这一步，后续所有 import 才解析得到。**
2. **配置层 `config.ts`**：用 `dotenv` 加载；校验 `RPC_URL` / `PRIVATE_KEY` 非空（空则 `throw`，由 index 捕获退出）；解析可选 `LIQUIDATION_POLL_INTERVAL_MS`（默认 15000）、`LIQUIDATION_MAX_AMOUNT_OUT`（默认 `undefined`=全额）、`LIQUIDATION_DRY_RUN`（默认 false）。所有数值做正整数校验。
3. **客户端层 `clients.ts`**：先 `createPublicClient({ transport: http(RPC_URL) })` 调 `getChainId()` 得 `chainId`；`const deployment = getDeployment(chainId)`（84532/31337 命中 SSOT；未知链抛错，由 index 退出）。**根据 chainId 解析 viem `chain` 对象**：`84532 → baseSepolia`、`31337 → foundry`（均从 `viem/chains` 导入），未知链用 `defineChain({ id: chainId, name: 'unknown', nativeCurrency: {...}, rpcUrls: { default: { http: [RPC_URL] } } })`。把同一个 `chain` + `transport` 同时传给 `createPublicClient` 与 `createWalletClient({ account: privateKeyToAccount(PRIVATE_KEY) })`——**必须传 chain 而非 `undefined`**，否则 viem 不知道 Base 的 EIP-1559 费率市场，`writeContract` 的 gas 估算/序列化会退化（实测 Base 上不传 chain 虽能发 legacy tx，但费率不正确）。导出 `{ publicClient, walletClient, deployment, chainId, keeperAddress }`。
4. **重试工具 `retry.ts`**：`withRetry<T>(fn, { attempts, baseDelayMs })`，对 RPC 错误 / `viem` `HttpRequestError`/`ExecutionRevertedError`（视情况）退避重试；致命错误（如签名失败）直接抛。
5. **清算 job `liquidation.ts`**：
   - `runLiquidationTick(ctx)`：`publicClient.readContract({ address: pair, abi: liquidationPairAbi, functionName: 'liquidatableBalanceOf' })` → `available`。
   - `available == 0` → debug 日志，return。
   - `amountOut = min(available, MAX ?? available)`；`amountIn = readContract computeExactAmountIn(amountOut)`。
   - 奖币地址 `tokenIn = readContract liquidationPair.tokenIn()`（启动时缓存一次）；查 `balanceOf(keeper)` 与 `allowance(keeper, pair)`。
     - 余额 `< amountIn` → warn「奖币不足，跳过」（不崩溃），return。
     - 授权 `< amountIn` → approve 给 `amountIn` 加 5% 向上取整的余量（缓解 read→write 间价格上涨导致 approve 不足而 revert；见 Risks TOCTOU），`walletClient.writeContract approve(pair, amountInWithMargin)` → 等 receipt。当前奖币是 OZ `MockERC20`，无 USDC 式「非零→非零需先归零」限制，直接设置即可。
   - **非 dry-run**：`const hash = await walletClient.writeContract({ address: pair, abi: liquidationPairAbi, functionName: 'swapExactAmountOut', args: [amountOut, keeperAddress] })` → `await publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 })` → 从 receipt `logs` 用 `parseEventLogs({ logs, abi: liquidationPairAbi })` 过滤 `Liquidation` 事件，记录实际 amountIn/amountOut（以事件为准，因合约会上钳）。
   - **dry-run 必须 100% 只读**：info 日志打印意图（available / amountOut / amountIn / 奖币余额 / 是否已授权），**approve 与 swap 都跳过**，不发任何交易。
   - 所有 read/write 包在 `withRetry` 内；单次 tick 顶层 try/catch 记录错误，不让循环挂掉。
6. **runner `index.ts`**：
   - 启动日志：chainId、各部署地址、keeper 地址、轮询间隔、dry-run 状态（**不打私钥**）。
   - `let inFlight = false`；`setInterval` 每 `POLL_INTERVAL_MS`：若 `inFlight` return；否则 `inFlight = true; runLiquidationTick(ctx).finally(() => inFlight = false)`。
   - receipt 等待设超时（如 120s）：超时则记 error 并释放锁，让下一 tick 重试（避免卡住 mempool 的旧 tx 永久阻塞）。
   - 注册 `process.on('SIGINT'/'SIGTERM')`：`clearInterval`，等当前 tick 结束（或超时）后 `process.exit(0)`。
   - draw job 占位：注释 `// TODO(P2-2): draw loop — poll PrizePool.nextDrawStart(), call RngRelay.requestDraw()`，不实现。
7. **文档同步**：更新 `keeper/ARCHITECTURE.md`（清算循环已实现 + 资金前提）与 `docs/architecture/module-contracts.md` §3（no-op → 清算已实现）。
8. **实现后**：跑验证（见下），通过后更新 `docs/project-status.md`（keeper 进度 + P2-1 ✅ + G2 部分完成）。

## Dependencies and Considerations

- **viem 版本**：keeper 已依赖 `viem ^2.21.0`；`privateKeyToAccount` 来自 `viem/accounts`，`http`/clients 来自 `viem`。SDK 的 `as const` ABI 与 viem v2 类型兼容（前端已在用）。
- **workspace TS 源码解析**：`@prize-savings/contracts` 的 `main`/`types` 指向 `src/index.ts`。keeper `tsconfig` 用 `moduleResolution: NodeNext` + `skipLibCheck: true`，tsc 会跟随包的 `types` 字段类型检查 TS 源码（前端已用同一模式，经 `transpilePackages`）。若 tsc 解析失败，回退方案：在 `keeper/tsconfig.json` 加 `paths` 映射或把 SDK 先 `build` 到 `dist`。
- **链 ID 推导**：从 `publicClient.getChainId()` 取，不额外加 `CHAIN_ID` env，避免与 RPC 不一致。31337/84532 命中 SSOT；其他链 `getDeployment` 抛错 → keeper 退出并提示配置。
- **不自动 mint 奖币**：保持协议纯净；资金不足仅 warn 跳过。测试网运营用 `cast send` mint 充值（已在 `keeper/ARCHITECTURE.md` 与 `.env.example` 注明）。
- **幂等 / 防重入**：单实例 in-flight 锁；链上 `amountOut==0` 短路 + 上钳保证重复提交不会双花。不设计多实例分布式锁（M0 单 keeper 足够；多实例竞争由链上余额自然解决，最坏是抢跑 revert）。
- **范围控制**：P2-1 只做清算；`requestDraw` / VRF 监控属 P2-2。runner 预留 draw job 槽位但不写实现，避免 scope creep。

## Validation

- `pnpm install` 成功，`pnpm-lock.yaml` 更新（CI `--frozen-lockfile` 通过）。
- `pnpm keeper:build`（tsc strict + `noEmit`）通过，无类型错误——这是 CI 的 keeper gate。
- **运行时启动检查（必做，CI 不会覆盖）**：`pnpm keeper:dev`（tsx）能正常启动——进程不崩、SDK import 解析成功、启动日志打印 chainId/部署地址/keeper 地址。这是验证「tsx 运行时方案」真正生效的关键，光 `tsc` 通过不够。
- 本地干跑冒烟（anvil，31337）：`pnpm chain` + `pnpm deploy:local` 后，设 `LIQUIDATION_DRY_RUN=true` 跑 `pnpm keeper:dev`，确认：启动日志打印正确地址、每 tick 读到 `liquidatableBalanceOf`（无收益时为 0）、不发任何交易、Ctrl-C 优雅退出。
- **单元测试范围说明（刻意不做）**：keeper 仓库当前无测试框架（无 vitest/jest），P2-1 不引入新测试框架与 CI 测试步骤（避免 scope creep）。清算的链上语义（上钳、零值短路、奖币转移）已由 `contracts/test/LiquidationPair.t.sol` 覆盖；keeper 侧的正确性靠 `tsc` 类型门 + 上述运行时/干跑/真实清算冒烟验证。`withRetry` 等纯函数如后续抽离，可在 P2-2 一并补 vitest。
- （可选）真实清算冒烟：anvil 上制造 yield（存款 + warp 时间，参考 manual-e2e 路径 A），给 keeper 钱包 mint 奖币，关 dry-run，观察 `swapExactAmountOut` 成功 + `Liquidation` 事件解析正确 + `pendingRequestId` 无关。此步属增强验证，非 CI 必需。
- `pnpm contracts:abis` 重生成后 `git diff --exit-code` 无 ABI 漂移（本计划不改合约，预期无 diff）。
- `forge test --root contracts` 仍 61 passed / 0 failed / 1 skipped（无合约改动）。
- 文档同步检查：`keeper/ARCHITECTURE.md`、`docs/architecture/module-contracts.md` §3、`docs/project-status.md` 与代码一致。

## Risks

- **workspace 依赖解析（已实证降级）**：曾担忧 NodeNext 解析 `.ts` 源码会失败。已在隔离环境用仓库 tsc 实测：import SDK 源码**类型检查 0 error**（`@types/node` 就位时 `process` 全局可用，SDK 无扩展名相对导入也不报错）。运行时 `node` 无法加载 `.ts` 已通过走 tsx 解决（实测 tsx 静态 import 成功执行）。剩余风险仅在「CI 干净环境 `--frozen-lockfile` 下 lockfile 未同步」→ 缓解：`pnpm install` 后确认 lockfile 变更并提交。
- **mempool 卡住的交易阻塞循环**：低 gas 交易长期 pending，in-flight 锁导致后续清算延误。缓解：`waitForTransactionReceipt` 设 120s 超时释放锁并记 error；P2-1 不做 gas 费 bump（已知限制，主网前 P3 可补 fee 替换）。注意：超时释放后若旧 tx 仍 pending，下一 tick 重发可能拿到相同 nonce 形成替换（无 bump 则继续 pending）——M0 可接受，真正上线前需补 fee 市场监控。
- **奖币余额不足导致长期不清算**：keeper 无奖币则只 warn 不执行。缓解：启动日志 + 每 tick warn 明确提示「奖币不足」；运营侧设置奖币余额告警（M0 人工）。
- **价格/余额在 read 与 write 之间变化**（TOCTOU）：`amountIn` 基于 read 时价格，write 时价格可能已变 → `swapExactAmountOut` 用 write 时实时价，keeper 实际支付可能略多于预估；奖币 approve 给足本次 amountIn 即可（预估偏保守则可能 approve 不足 → 本次 revert，下一 tick 重试）。缓解：approve 时给 `amountIn` 加小幅冗余（如 ×1.005 向上取整）或直接 approve 一个较大的固定 buffer；本计划采用「approve 预估 amountIn + 5% 余量上限」，避免 revert 又不过度授权。
- **私钥泄露**：`.env` 已 gitignore；代码与日志禁止打印私钥/完整签名。缓解：config 校验只检查非空，不输出值；启动日志只打 keeper 地址。
