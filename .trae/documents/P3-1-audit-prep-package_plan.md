# P3-1 审计准备包 实施计划

> 目标：为 M1 第三方审计（Code4rena / 0xMacro / Sherlock 等）准备一份可直接交付的「审计准备包」，覆盖项目状态里 P3-1 要求的三件事——**不变量文档、攻击面分析、已知风险**——外加审计员必需的范围界定与测试覆盖说明。同时修正在读源码时发现的 2 处会误导审计员的文档漂移。

## 仓库调研结论

**已有、可复用（不重复造，审计包只链接 + 增量补全）：**
- [docs/architecture/contracts.md](file:///Users/mac/work/2026/web3/prize-savings/docs/architecture/contracts.md)：已有「合约清单 / 依赖图 / 开奖状态机 / 中奖算法 / 全局不变量表 / 权限与资金边界表」。审计包的「不变量」「攻击面-权限」在此基础上**加深 + 补 per-contract 不变量**，不复制粘贴。
- [docs/architecture/overview.md](file:///Users/mac/work/2026/web3/prize-savings/docs/architecture/overview.md)：系统级资金流总览，审计包链接。
- [contracts/ARCHITECTURE.md](file:///Users/mac/work/2026/web3/prize-savings/contracts/ARCHITECTURE.md)：测试布局表，审计包的「测试覆盖」基于此 + 实跑数字。
- [docs/project-status.md](file:///Users/mac/work/2026/web3/prize-savings/docs/project-status.md) §2.2：验证硬证据（61 passed / 0 failed / 1 skipped，Base Sepolia 真实部署 + VRF 开奖），审计包链接。
- [docs/prd/prize-savings-lottery-design.md](file:///Users/mac/work/2026/web3/prize-savings/docs/prd/prize-savings-lottery-design.md) §10.2：产品级风险表，审计包的「已知风险」在此基础上落到**代码行级**。

**发现的 2 处文档漂移（会误导审计员，必须先修）：**
1. [contracts/src/PrizePool/PrizePool.sol:12](file:///Users/mac/work/2026/web3/prize-savings/contracts/src/PrizePool/PrizePool.sol#L12) NatSpec 仍写「随机数由白名单 keeper 通过 awardDraw 注入（M0 不做链上 VRF）」——但 VRF 已在 v0.4.1 集成（RngRelay 是唯一 drawManager，随机数只能来自 VRF 回调，见 [RngRelay.sol](file:///Users/mac/work/2026/web3/prize-savings/contracts/src/RngRelay/RngRelay.sol)）。
2. [docs/architecture/contracts.md:128](file:///Users/mac/work/2026/web3/prize-savings/docs/architecture/contracts.md#L128) 仍指向已废弃的 ADR-0003「上线前接入可验证随机源」——现状是已接入，需改为说明 VRF 信任模型 + 指向 RngRelay。

**当前测试实跑（本计划生成时）：** `forge test --root contracts` → **61 passed / 0 failed / 1 skipped，14 套件**（`ForkStataYield` 因无 `BASE_RPC_URL` 预期 skip）。handler 状态机 fuzz 256 runs × 2 种 TWAB 实现。

**显式需在审计范围中排除的目录/文件（避免审计员误判或浪费时间）：**
- `contracts/src/Claimer/`、`VaultFactory/`、`RngRelayAuction/`：仅 `.gitkeep` 空占位，M2/M3 才实现。
- `contracts/src/mocks/`：仅本地链/测试用，不上生产。
- `frontend/`、`keeper/`、`subgraph/`：非本次合约审计范围（可在 scope 文档一句话说明）。
- `contracts/lib/`：第三方依赖（forge-std / OZ v5 / chainlink-evm），其自身审计不在本次范围。

## 文件与模块

### 需修正（现有文件）
- [contracts/src/PrizePool/PrizePool.sol](file:///Users/mac/work/2026/web3/prize-savings/contracts/src/PrizePool/PrizePool.sol)：更新 L12 NatSpec 注释（仅注释，不改逻辑）。
- [docs/architecture/contracts.md](file:///Users/mac/work/2026/web3/prize-savings/docs/architecture/contracts.md)：修正 L128 漂移段。
- [docs/README.md](file:///Users/mac/work/2026/web3/prize-savings/docs/README.md)：在「从哪读起」表加一行指向 `audit/`，并加 ADR 索引之外的 `audit/` 小节。
- [docs/project-status.md](file:///Users/mac/work/2026/web3/prize-savings/docs/project-status.md)：P3-1 行标记 ✅ 完成（在实现全部完成后更新，符合其「阶段节点刷新」维护规则）。

### 新建（审计包，放在 `docs/audit/` 下，遵循就近/SSOT 规则——只链接不复制 ABI/地址）
- `docs/audit/README.md`：审计包入口——写给审计员的导览：commit 哈希、如何 build/test、各子文档导航、与活文档的关系。
- `docs/audit/scope.md`：审计范围——in-scope 合约清单（带文件路径 + 一句话职责）、显式 out-of-scope（占位目录 / mocks / lib / 非合约模块）、目标链、部署地址 SSOT 链接（`packages/contracts/src/deployments.ts`，不复制地址）、依赖版本（solc 0.8.24、OZ v5.0.0、chainlink contracts-v1.5.0、forge-std v1.9.6）。
- `docs/audit/invariants.md`：形式化不变量——3 条全局不变量（已有表加深：每条给「命题 / 代码保证机制（精确到文件:行）/ 破坏会怎样 / 测试证据」）+ **per-contract 不变量**（实现前先逐一核对源码再落文档，不先断言）：PrizePool 单档领取 ≤ tierBudget、`Σ tierBudget == drawAmount` 故 `_reserve >= 0` 不会下溢、`prizeToken.balanceOf(PrizePool) >= _reserve`（奖币只经 claimPrize 流出且同步扣 _reserve，无其他提款路径）、draw 固化后不可变；PrizeVault `liquidatableBalanceOf` 只暴露超额；RngRelay 随机数仅来自 VRF 回调 + `pendingRequestId` 在途互斥；TwabController `onlyVault` 唯一写入口。
- `docs/audit/attack-surface.md`：攻击面分析——信任边界图、**角色与特权函数矩阵**（owner / drawManager / liquidationPair / vault / 任意地址，每个能做什么 + 红线「不能冻结/挪用用户资金」核对）、**immutable vs owner-settable 参数对照表**（部署后锁死的：yieldVault/prizeToken/twabController/drawPeriodSeconds/drawPeriodOffset；owner 运行时可改的：drawManager/liquidationPair/yieldBuffer 及 RngRelay 的 keyHash/subId/confirmations/callbackGasLimit——逐一说清每项能影响什么、不能影响什么）、资金流入口清单（deposit/withdraw/transferTokensOut/awardDraw/fulfillRandomWords/claimPrize）、外部依赖与信任假设（VRF coordinator、Aave Pool / StataToken、USDC、yieldVault 为 immutable）、漏洞分类自查：
  - **重入**：经核实**全仓未使用 ReentrancyGuard，OZ ERC4626 也不内置重入守卫**——不写「基类自带防护」这种错误表述；改为逐函数核实 CEI（checks-effects-interactions）顺序 + 外部合约为 immutable 的信任前提：`_withdraw` 的 `_burn` 在 `_pullAssets`/转账之前、`claimPrize` 的 `_claimed`/`_tierClaimed`/`_reserve` 记账在 `safeTransfer` 之前、`_deposit` 中 `_mint` 在 `yieldVault.deposit` 之后但因份额 1:1 不构成盗刷（需写明推理）；
  - 舍入：取整方向与 yield buffer 缓解；闪电贷：TWAB 时间加权抗；访问控制：各修饰器；front-running/MEV：requestDraw 与清算的可组合性。
  - **owner 公平性中心化风险（单列）**：owner 不能盗刷/冻结用户资金（红线成立），但 `PrizePool.setDrawManager` 可更换开奖者、RngRelay owner setter 可改 VRF 参数——理论上 owner 可注入自选随机数影响中奖者，构成公平性残余风险，M1 需评估是否加 timelock/多签。
- `docs/audit/known-risks.md`：已知风险与残余风险——逐项列出、缓解、残余风险等级：取整导致零损失瞬时破缺（`RoundingInvariants` + Deploy buffer 缓解，残余）、yieldVault 流动性不足 → `_pullAssets` 无法凑够 → 赎回 revert（DoS，非资金损失）、VRF 订阅余额耗尽 → 开奖停摆（`resetPendingRequest` 安全阀，liveness 风险非安全风险）、`nativePayment: true` 仅支持 Base 等链、keeper 无退避/Gas bump（M0）、单资产单 vault（M0 范围）、**owner 公平性中心化**（`setDrawManager` + RngRelay setter 可影响随机种子/中奖者，不盗刷但影响公平，残余；M1 评估 timelock/多签）、无重入守卫（靠 CEI，残余风险需审计员确认无遗漏路径）。
- `docs/audit/test-coverage.md`：测试覆盖映射——基于 `contracts/ARCHITECTURE.md` 测试表 + 实跑数字（61/0/1），按合约列「覆盖的关键性质 / 未覆盖或薄弱项」；明确说明未做的：形式化验证（Certora）、gas 优化审计、经济/MEV 建模、主网真实广播（仅 fork dry-run）。

## 实施步骤（依赖有序）

1. **修漂移**（先做，保证后续文档引用的现状准确）：
   - 改 `PrizePool.sol` L12 NatSpec：改为「随机数由 drawManager（RngRelay）在 VRF 回调中注入；详见 RngRelay」。
   - 改 `docs/architecture/contracts.md` L128 段：删除指向 ADR-0003 的「上线前接入」表述，改为「随机数已由 Chainlink VRF v2.5 经 RngRelay 提供，owner/drawManager 不能自选随机数」。
2. **建 `docs/audit/scope.md`**：先定范围，其他文档都以它为边界。
3. **建 `docs/audit/invariants.md`**：在 contracts.md 现有三不变量表基础上加深 + 补 per-contract；每条带文件:行引用。
4. **建 `docs/audit/attack-surface.md`**：写角色/特权矩阵与资金入口、外部依赖、漏洞分类自查；引用源码行号。
5. **建 `docs/audit/known-risks.md`**：汇总 PRD §10.2 + 各 ADR + 测试中暴露的已知问题，落到代码行级，标注残余。
6. **建 `docs/audit/test-coverage.md`**：测试映射 + 未覆盖声明。
7. **建 `docs/audit/README.md`**：导航 + 如何跑 + commit 哈希（实现时 `git rev-parse --short HEAD` 取值）。
8. **挂索引**：更新 `docs/README.md` 把 `audit/` 加入「从哪读起」与模块/专题文档列表。
9. **更新快照**：`docs/project-status.md` P3-1 行标 ✅，并在 §2.1 文档体系行补「审计准备包已就绪」。
10. **验证**（见下）。

## 依赖与注意事项

- **SSOT 规则**：审计包**不复制** ABI、合约地址、事件签名；一律用 `file:///` 行级链接指向源码或 `packages/contracts`。地址只链接 `deployments.ts`。
- **不改任何合约逻辑**：本次唯一源码改动是 `PrizePool.sol` 的一行注释；其余全是文档。若实现中发现代码本身有问题，**不在本任务范围修**，应记录到 known-risks 并另起任务。
- **不变量先验证再落文档**：写 `invariants.md` 前，对每条 per-contract 不变量重新核对源码（不只凭推理），确认行号与机制；发现不成立的命题**不写入**，改为记入 known-risks。
- **行号引用会随提交漂移**：用相对稳定的函数/修饰器锚点描述 + 行号，行号仅作辅助；审计员以代码为准。
- **commit 哈希**：scope/README 写「生成时 commit」，实现时取当前 HEAD；若实现期间有新提交，以最终提交为准并统一更新。
- **语言**：文档用中文（与仓库现有文档一致）；但专有名词（invariant / reentrancy / TWAB / VRF）保留英文，便于审计员检索。
- 遵循 [docs/架构文档组织方式.md](file:///Users/mac/work/2026/web3/prize-savings/docs/架构文档组织方式.md)：图表用 Mermaid 内联，不存二进制。

## 验证（实现后执行）

1. `forge build --root contracts` 与 `forge fmt --root contracts --check`：注释改动不破坏编译与格式。
2. `forge test --root contracts`：仍为 61 passed / 0 failed / 1 skipped（确认未碰逻辑）。
3. 全仓 grep 确认无「不做链上 VRF / 白名单 keeper 注入」残留矛盾（`contracts/src`、`docs/`）。
4. 人工核对 `docs/audit/` 内所有 `file:///` 链接与行号指向真实存在的位置（重点：invariants / attack-surface 的源码引用）。
5. `docs/README.md` 新链接可点击；`docs/audit/README.md` 导航到各子文档无误。
6. （可选，若本机有 slither）`slither contracts/` 跑一次静态分析，结果作为审计包附录或已知风险输入；无则跳过，不阻塞交付。

## 风险与处理

- **过度文档化风险**：审计包可能写成与现有活文档重复。处理：以「链接 + 增量」为主，每篇新文档只填现有文档没有的**审计员视角**内容（形式化命题、行级攻击面、残余风险）。
- **行号漂移**：处理见上，行号辅助、锚点为主。
- **范围界定争议**：哪些算 in-scope。处理：在 scope.md 明确列出并在 README 突出；占位目录显式标 out-of-scope，避免审计员要求审计空目录。
- **发现真实代码问题**：若写攻击面时发现疑似漏洞，**不擅自修**（不在 P3-1 范围，且修逻辑需回归测试），记入 known-risks 并提示用户另开修复任务。
