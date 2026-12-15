# Keeper 主网硬化实施计划（v2）

> 范围：仅 keeper 模块及其文档。目标是让 keeper 在 Base 主网（8453）长期无人值守运行时，避免三类主网故障：
> 1. **DrawFailed 无退避** → 持续重发 `requestDraw`，空耗 VRF 订阅 ETH 与 gas；
> 2. **交易卡住未确认无 gas bump** → 超时后用新 nonce 重发，造成 nonce 乱序 / 重复交易浪费 gas；
> 3. **Base 主网链未注册** → `clients.ts` 走 `defineChain("unknown")`，EIP-1559 费率估算退化（gas bump 的前提是费率估算正确）。
>
> 本计划是 P3-3 主网上线的子任务，从原 P3-3 计划拆出独立审批。

## v2 修订要点（相对 v1，回应合理性审核）

1. **gas bump 完整保留**（你确认不可省），不拆 Layer 1/2，本迭代一次做完。
2. **补 nonce 竞争窗口处理**（v1 缺口）：每次重发前先确认旧 hash 未确认；捕获 `nonce too low` / `replacement transaction underpriced` 并正确处置，避免把确定性错误当 RPC 抖动重试、避免 nonce 复用崩溃。
3. **soak 门禁重定位**：V6 由"我的执行 step"改为**你在主网前自验的检查项**；我提供可复现的 smoke 脚本与验收清单（`docs/testing/`），不把需要 3 天 + 测试网资金的运行列为我的交付物。V1–V3、V5 的 anvil 部分我可本地执行验证。
4. **R9 文档状态分阶段**：代码合入时标「已实现，待 testnet soak 验证」；仅在 V6 通过后才翻「已缓解」，避免文献漂移。

---

## 1. 仓库调研结论

### 1.1 当前 keeper 架构（已核实）

- 入口 [index.ts](../keeper/src/index.ts)：`setInterval` 轮询，`inFlight` 锁保证串行（draw 在前、liquidation 在后），`runGuarded` 吞掉单 tick 错误（按签名去重日志），SIGINT/SIGTERM 优雅退出。
- [draw.ts](../keeper/src/draw.ts)：每 tick 读 `pendingRequestId` + `nextDrawStart`；在途等回调；pending 归零后对比 `nextDrawStart` 是否推进判定 **DrawFulfilled / DrawFailed**；到期调 `requestDraw`。
- [liquidation.ts](../keeper/src/liquidation.ts)：读可清算额 → 算 amountIn → 查余额/allowance → approve（不足时）→ `swapExactAmountOut`。
- 所有写交易模式一致：`withRetry(() => walletClient.writeContract(...))` 提交（3 次指数退避，仅覆盖 RPC 抖动）→ `publicClient.waitForTransactionReceipt({ hash, timeout: 120_000 })` 等确认。
- [retry.ts](../keeper/src/retry.ts) 注释明确：`waitForTransactionReceipt` **不走** withRetry，超时由上层捕获释放锁。
- [clients.ts](../keeper/src/clients.ts)：`resolveChain` 只认 `baseSepolia`(84532) / `foundry`(31337)，其余兜底 `defineChain({ name: "unknown" })`，无 `fees` 配置。
- keeper **无单测框架**（项目规则确认）：验证靠 `tsc --noEmit` + 运行时冒烟 + anvil E2E（见 [keeper/ARCHITECTURE.md](../keeper/ARCHITECTURE.md)）。

### 1.2 三类故障的根因（已定位到行）

| 故障 | 根因位置 | 后果 |
|------|----------|------|
| DrawFailed 无退避 | [draw.ts:73-86](../keeper/src/draw.ts#L73-L86) 检测到 DrawFailed 只 `warn`，**不设冷却**；下一个 tick `now >= nextTs` 仍成立 → 立刻重发 `requestDraw` | 若 awardDraw 持续 revert（如回调 gas 不足 / 奖池异常），每 15s 烧一次 VRF 订阅 ETH + gas，直到订阅耗尽 |
| 无 gas bump | [draw.ts:113](../keeper/src/draw.ts#L113)、[liquidation.ts:105](../keeper/src/liquidation.ts#L105)、[liquidation.ts:117](../keeper/src/liquidation.ts#L117)：`waitForTransactionReceipt` 超时直接 throw，原 tx 仍在 mempool；下 tick 用**新 nonce** 重发 | Base 拥堵时旧 tx 可能数分钟后才确认，与新 tx 同效竞争；旧 tx 确认后产生重复副作用（requestDraw 第二次 revert 浪费 gas；swap 第二次 revert）；nonce 出现空洞 |
| Base 主网费率退化 | [clients.ts:11-20](../keeper/src/clients.ts#L11-L20) 无 8453 分支 | viem 用默认费率估算，在 EIP-1559 市场下可能长期低估 → 交易卡在 mempool → 恰好触发上述无 gas bump 故障 |

### 1.3 设计约束（不可破坏）

- **dry-run 必须 100% 只读**：draw.ts / liquidation.ts 都在 `config.dryRun` 分支提前 return，写交易只在非 dry-run 调用。`sendContractTxWithBump` 只能被这些非 dry-run 路径调用。
- **串行 nonce 正确**：index.ts 同 tick 内 draw→liquidation 串行、tick 间 in-flight 锁互斥，单进程内 nonce 天然有序。bump 捕获一次 nonce 并在重试中复用同一 nonce（`blockTag: "pending"` 读 count，含 mempool 中自己刚发的 tx）。
- **不碰合约**：本计划不改 `contracts/`，ABI 无需重生成，审计包不受影响。
- **替换交易费率约束**：Base（geth）要求 replacement tx 的 fee ≥ 原 fee 的 110%，否则 `replacement transaction underpriced`。bump 倍率默认 1.5x 并强制单调递增。
- **确定性错误不重试**：`nonce too low` / `replacement underpriced` 不是 RPC 抖动，重试无益；必须立即由 bump 控制流处置（见 §3 Step 3）。

---

## 2. 改动文件清单

| 文件 | 改动 | 说明 |
|------|------|------|
| `keeper/src/clients.ts` | 编辑 | `resolveChain` 增加 Base 主网分支：`if (chainId === base.id) return base;`（从 `viem/chains` 引入 `base`） |
| `keeper/src/config.ts` | 编辑 | 新增 5 个可选 env：`DRAW_BACKOFF_BASE_MS`、`DRAW_BACKOFF_CAP_MS`、`GAS_BUMP_MULTIPLIER`、`GAS_BUMP_MAX_ATTEMPTS`、`GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS`，均有默认值；扩展 `KeeperConfig` 接口；新增 `parsePositiveNumber` |
| `keeper/src/retry.ts` | 编辑（向后兼容） | `withRetry` 增加可选 `shouldRetry?: (err: unknown) => boolean`（默认 `() => true`，保持现有调用方行为不变）；gas.ts 传谓词，让 `nonce too low` / `replacement underpriced` 立即抛出、不被当抖动重试 |
| `keeper/src/gas.ts` | **新增** | `sendContractTxWithBump(ctx, params, cfg)`：捕获 nonce → 发送 → 等确认 → 超时同 nonce 提费重发 → 最多 N 次；**含 nonce 竞争窗口与确定性错误处置**；返回 `{ receipt, hash }` |
| `keeper/src/draw.ts` | 编辑 | (a) 新增 DrawFailed 退避状态机（模块级：`consecutiveDrawFailures` / `drawRetryNotBefore` / `failedAtNext`）；(b) `requestDraw` 改用 `sendContractTxWithBump` |
| `keeper/src/liquidation.ts` | 编辑 | `approve` 与 `swapExactAmountOut` 两处写交易改用 `sendContractTxWithBump` |
| `docs/testing/keeper-soak-checklist.md` | **新增** | soak 运行手册 + 验收清单（V6 的交付物，供你主网前自验） |
| `keeper/ARCHITECTURE.md` | 编辑 | 文档化退避状态机、gas bump 流程（含 nonce 竞争处理）、新增 env 默认值；更新「已知限制」R9 为「已实现，待 soak 验证」 |
| `docs/audit/known-risks.md` | 编辑 | R9 标「已实现（退避 + gas bump），待 testnet soak 验证」，指向 `gas.ts` / `draw.ts`；**V6 通过后再翻「已缓解」**（第二步，不在本次合入） |
| `docs/architecture/deployment.md` | 编辑 | 「keeper 运行 / 已知限制」节同步为「已实现待验证」 |
| `docs/architecture/module-contracts.md` | 编辑（若 §3 提及 keeper 限制） | 同步 |

> 不改：`contracts/**`、`index.ts`（runner 结构不变）。

---

## 3. 实施步骤（依赖有序）

### Step 1 · `clients.ts` 注册 Base 主网（低风险，先做）
- 从 `viem/chains` 引入 `base`。
- `resolveChain` 在 `baseSepolia` 分支前加 `if (chainId === base.id) return base;`。
- 验证：`base` 含 `fees` 配置（EIP-1559），viem 费率估算走官方预设。

### Step 2 · `config.ts` 新增配置项
在 `KeeperConfig` 接口加：
```ts
drawBackoffBaseMs: number;           // 默认 60_000（1min），env DRAW_BACKOFF_BASE_MS
drawBackoffCapMs: number;            // 默认 1_800_000（30min），env DRAW_BACKOFF_CAP_MS
gasBumpMultiplier: number;           // 默认 1.5，env GAS_BUMP_MULTIPLIER（校验 >1.1）
gasBumpMaxAttempts: number;          // 默认 3，env GAS_BUMP_MAX_ATTEMPTS
gasBumpPerAttemptTimeoutMs: number;  // 默认 90_000，env GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS
```
- 新增 `parsePositiveNumber`（允许小数，给 multiplier 用）；`gasBumpMultiplier` 校验 `> 1.1`（否则 replacement 必 underpriced）。
- `loadConfig()` 填入默认值。

### Step 3 · 新增 `keeper/src/gas.ts`（核心：bump + nonce 竞争窗口处理）

**控制流伪代码（实现时用 viem 泛型保类型安全）：**
```
async function sendContractTxWithBump(clients, params, cfg):
  nonce = await publicClient.getTransactionCount({ address: keeperAddress, blockTag: "pending" })  // 捕获一次
  hashes = []
  lastFees = null
  for attempt = 0; attempt < cfg.gasBumpMaxAttempts; attempt++:
    // —— 重发前竞争窗口守卫：先确认旧 hash 没有在等待期间被确认 ——
    const prior = await findConfirmedReceipt(publicClient, hashes)   // 一次性轮询，不 sleep
    if (prior): return { receipt: prior, hash: prior.transactionHash }

    const fees = attempt === 0
      ? null                                                          // 首次用 viem 默认估算（基线）
      : bumpFees(await publicClient.estimateFeesPerGas(), lastFees, cfg.gasBumpMultiplier)

    let hash
    try:
      // withRetry 仅重试瞬态 RPC 错误；nonce-too-low / underpriced 通过 shouldRetry 谓词立即抛出
      hash = await withRetry(
        () => walletClient.writeContract({ ...params, nonce, ...fees }),
        { shouldRetry: (err) => !isNonceTooLow(err) && !isReplacementUnderpriced(err) },
      )
    catch err:
      if isNonceTooLow(err):
        // nonce 已被消耗 → 我们某个 hash（或同 nonce 的替换交易）已上链
        const r = await findConfirmedReceipt(publicClient, hashes)          // 立即查
        if (r): return { receipt: r, hash: r.transactionHash }
        const r2 = await waitForReceiptOfAny(publicClient, hashes, 15_000)  // 等 receipt 传播
        if (r2): return { receipt: r2, hash: r2.transactionHash }
        throw new Error(`nonce ${nonce} consumed by a tx not in [${hashes}]; aborting (single-keeper invariant violated)`)
      if isReplacementUnderpriced(err) && fees:
        // 提费幅度不够 → 强制抬升费率下限，同一次 attempt 内重发（不消耗 attempt 配额）
        lastFees = bumpFees(fees, lastFees, cfg.gasBumpMultiplier, forceHigherFloor = true)
        warn(`[gas-bump] replacement underpriced, raising fee floor (nonce=${nonce})`)
        continue
      throw err   // 其余错误向上抛，由 runGuarded 捕获（不杀死循环）

    hashes.push(hash)
    lastFees = fees
    const receipt = await raceAnyReceipt(publicClient, hashes, cfg.gasBumpPerAttemptTimeoutMs)
    if (receipt): return { receipt, hash: receipt.transactionHash }
    warn(`[gas-bump] attempt ${attempt+1}/${cfg.gasBumpMaxAttempts} unconfirmed after ${cfg.gasBumpPerAttemptTimeoutMs}ms; bumping (nonce=${nonce}, submitted=${hashes.length})`)

  throw new Error(`tx unconfirmed after ${cfg.gasBumpMaxAttempts} bump attempts (nonce=${nonce}, hashes=${hashes.join(',')})`)
```

**辅助函数：**
- `bumpFees(reEstimate, lastFees, mult, forceHigherFloor=false)`：
  - 守卫：若 `reEstimate.maxPriorityFeePerGas == null` → 抛 `Error("chain not EIP-1559; gas bump requires maxPriorityFeePerGas")`（Base 是 EIP-1559，此守卫防误用在 legacy 链上）。
  - 若 `lastFees == null`（第一次 bump）：返回 `{ maxPriorityFeePerGas: reEstimate * mult, maxFeePerGas: reEstimate.maxFee * mult }`。
  - 否则：`max(reEstimate * mult, lastFees * 1.1)`，保证 ≥ 上次的 110%（满足 replacement 规则）；`forceHigherFloor` 时同样取 `lastFees * 1.1` 为下限。
- `findConfirmedReceipt(publicClient, hashes)`：对每个 hash `getTransactionReceipt`，catch「not found」跳过，返回第一个非 null receipt；**不 sleep**（用于重发前的快速守卫）。
- `raceAnyReceipt(publicClient, hashes, timeoutMs)`：每 `pollingInterval=3000ms` 轮询所有 hash，任一确认即返回；到 timeout 返回 null。单 hash 抛错（已被同 nonce 新交易取代而 prune）跳过。
- `waitForReceiptOfAny(publicClient, hashes, timeoutMs)`：同 `raceAnyReceipt`，供 nonce-too-low 分支用。
- `isNonceTooLow(err)`：`err instanceof Error && /nonce too low/i.test(err.message)`（含 viem 包装后的消息）。
- `isReplacementUnderpriced(err)`：`err instanceof Error && /replacement transaction underpriced/i.test(err.message)`。

**关键正确性点：**
- **类型安全**：`params` 类型为 `Parameters<Clients["walletClient"]["writeContract"]>[0]`，保留 ABI 编译期检查。
- **nonce 捕获一次、全程复用**：`getTransactionCount({ blockTag: "pending" })` 只在函数入口读一次；即便 RPC 不支持 `pending`（回退 latest），nonce-too-low 分支也能自愈（只是多一次往返），不会错误重发。
- **竞争窗口**：每次重发前 `findConfirmedReceipt` 守卫；发送阶段的 `nonce too low` 被识别为「已确认」而非失败。
- **dry-run 不触达**：调用方（draw/liquidation）已在 dry-run 分支 return；函数内不二次检查 dryRun（单一职责）。

### Step 4 · `draw.ts` 接入退避 + bump
**(a) 退避状态机**（模块级变量，紧邻现有 `lastPendingId` 等）：
```ts
let consecutiveDrawFailures = 0;
let drawRetryNotBefore = 0;        // epoch ms；0 表示无冷却
let failedAtNext: bigint | null = null;
function resetDrawBackoff(): void { consecutiveDrawFailures = 0; drawRetryNotBefore = 0; failedAtNext = null; }
```
插入点：
1. 读到 `nextTs` 后、在途分支前：若 `failedAtNext !== null && nextTs > failedAtNext` → 有 draw 推进（自己或他人），`resetDrawBackoff()`。
2. pending 归零判定分支：成功（`nextTs > nextAtRequest`）→ `resetDrawBackoff()` 后 log；失败（DrawFailed）→ `consecutiveDrawFailures++`，`delay = min(base * 2^(n-1), cap)`，设 `drawRetryNotBefore = now + delay`、`failedAtNext = nextTs`，warn 含 `#n / delay`。
3. 到期请求前（`config.dryRun` 检查之后、发送之前）：若 `drawRetryNotBefore !== 0 && Date.now() < drawRetryNotBefore` → log 一次「in backoff cooldown」并 return。

**(b) bump**：把 `requestDraw` 的 `writeContract` + `waitForTransactionReceipt` 替换为 `sendContractTxWithBump(...)`，后续 `parseEventLogs(receipt.logs)` 不变。

### Step 5 · `liquidation.ts` 接入 bump
`approve` 与 `swapExactAmountOut` 两处：各自的 `writeContract` + `waitForTransactionReceipt` 替换为 `sendContractTxWithBump(...)`。事件解析逻辑不变。

### Step 6 · 文档同步（分两阶段，防文献漂移）
**6a（本次代码合入时）**：
- `keeper/ARCHITECTURE.md`：新增「退避与 gas bump」小节（退避状态机 + bump 流程含 nonce 竞争处理 + 新增 env 默认值）；「已知限制」R9 改为 **「已实现，待 testnet soak 验证」**。
- `docs/audit/known-risks.md` R9：标 **「已实现（退避 + gas bump），待 V6 soak 验证」**，指向 `gas.ts` / `draw.ts`。
- `docs/architecture/deployment.md`、`module-contracts.md`（若提及）：同步为「已实现待验证」。
- 新增 `docs/testing/keeper-soak-checklist.md`：V6 的运行手册与验收清单（见 §4 V6）。

**6b（V6 soak 通过后，单独提交，不在本次合入）**：
- 将上述文档的 R9 状态从「待验证」翻为「已缓解」。

### Step 7 · 验证（见 §4，区分我可执行 vs 你自验）

---

## 4. 验证（keeper 无单测框架，按项目既有方式）

### 我可本地执行（anvil，无需真实资金）

| # | 验证 | 命令 / 操作 | 预期 |
|---|------|-------------|------|
| V1 | 类型门 | `pnpm keeper:build`（`tsc --noEmit`） | 通过；`gas.ts` 泛型不擦除 ABI 类型，调用处 functionName/args 仍被检查；`retry.ts` 改动不破坏现有调用方 |
| V2 | dry-run 只读 | `LIQUIDATION_DRY_RUN=true pnpm keeper:start` 指向 anvil，跑 ≥2 个 poll 周期 | 无任何 `writeContract` 广播；keeper 钱包 nonce 不变；日志只出现 `[dry-run]` 行 |
| V3 | anvil 回归（无改动路径） | 按 [manual-e2e-v2.1.md](../docs/testing/manual-e2e-v2.1.md) 现有 keeper E2E：anvil 部署 → 造收益 → keeper 自动 approve+swap → warp 到期 → requestDraw → 手动 fulfill | 清算事件解析正确、`nextDrawStart` 推进、drawId 递增；行为与硬化前一致（无回归） |
| V5 | bump 代码路径触发（anvil 模拟） | 临时设 `GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS=1000`，anvil 上跑清算；首次等待超时 → 触发同 nonce 重发 → 第二次确认 | 日志出现 `[gas-bump] attempt 1 unconfirmed; bumping`；最终返回确认 receipt；不抛 `nonce too low` 未处理错误；不产生重复确认 |

### 需你在测试网执行（我提供脚本/清单）

| # | 验证 | 谁执行 | 预期 / 验收 |
|---|------|--------|-------------|
| V4 | 退避触发（持久 DrawFailed） | 你（测试网 84532，或 anvil 构造会 revert 的 drawManager） | 日志：DrawFailed #1 → 60s 内不重发；#2 → 120s；递增至 cap 30min；一旦成功或观察到他人开奖 → 计数清零 |
| V6 | **Base Sepolia soak（主网前硬门禁）** | **你**（需测试网资金 + 连续运行） | 按 `docs/testing/keeper-soak-checklist.md` 运行：≥3 次真实开奖周期内，无 spurious bump（费率正常不触发 bump）、退避不误触发（正常开奖 `consecutiveDrawFailures` 恒为 0）、无 nonce 异常 / 无重复开奖、日志无 error 刷屏 |

> **V6 是接主网的前置条件**：未通过不把 keeper 连到主网。通过后执行 §3 Step 6b（文档翻「已缓解」），并把 soak 记录追加到 `docs/testing/manual-e2e-v2.1.md`。

---

## 5. 风险与应对

| 风险 | 应对 |
|------|------|
| gas bump nonce 处理错误 → 重复交易 / nonce 空洞 / 卡死 | nonce 入口捕获一次、全程复用；每次重发前 `findConfirmedReceipt` 守卫；发送阶段 `nonce too low` 识别为已确认（v2 新增）；V5 验证代码路径 |
| bump 倍率不足 → `replacement underpriced` 反复失败 | `bumpFees` 强制 `max(重估*mult, 上次*1.1)`；`config.ts` 校验 mult>1.1；捕获 `underpriced` 后同 attempt 内强制抬升下限重发（v2 新增），不消耗配额 |
| 确定性错误被 withRetry 误重试 → 浪费时间 / 掩盖问题 | `withRetry` 加 `shouldRetry` 谓词（向后兼容）；gas.ts 对 nonce-too-low / underpriced 返回 false 使其立即抛出（v2 新增） |
| bump 倍率过大 → 过度付 gas | mult 默认 1.5、maxAttempts=3（最坏约 3.4x），可配；Base 主网 gas 绝对值低，影响有限 |
| 退避过强 → 错过开奖窗口 / 故障恢复慢 | 退避仅在**确认 DrawFailed** 后触发；任何观察到的 draw 推进即清零；cap 30min；可配 base/cap |
| 引入回归破坏现有清算/开奖 | V2/V3 回归验证；dry-run 路径代码零改动（bump 函数不被 dry-run 调用） |
| keeper 无单测 → 逻辑错误难早发现 | 靠 tsc 类型门 + anvil V3/V5 + 测试网 V4/V6 soak；交易层逻辑以测试网实跑为可信验证 |
| Base 主网 `base` 链预设与 viem 版本不匹配 | 用当前锁定的 viem v2 版本；V1 编译通过即确认导出存在 |
| RPC 不支持 `pending` blockTag → nonce 捕获偏差 | nonce-too-low 分支自愈（v2 新增）；最坏多一次往返，不错误重发 |

---

## 6. 不在本计划范围

- `contracts/` 任何改动（含「固化 drawManager」）→ 属 P3-3 合约 / M2。
- 主网部署脚本、`DEPLOYMENTS[8453]`、前端 `chains.ts`、subgraph 主网实例 → 属 P3-3 主网上线主计划（待奖币 / VRF / 多签决策后推进）。
- owner 转多签、bug bounty / SECURITY.md → 属 P3-3 运维部分。
- keeper 容器化（Dockerfile）、进程监控告警 → 上线后运维项。
- V6 soak 的实际运行（需测试网资金与时间）→ 由你按 checklist 执行，我不代跑。
