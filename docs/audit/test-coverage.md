# 测试覆盖映射（Test Coverage）

> 基线：`forge test --root contracts`（生成时 commit `1f4025e`）→ **61 passed / 0 failed / 1 skipped，14 套件**。`ForkStataYield` 因无 `BASE_RPC_URL` 环境变量预期 skip（设 `BASE_RPC_URL` 后即跑主网 fork）。
> 测试布局与运行说明见 [contracts/ARCHITECTURE.md](../../contracts/ARCHITECTURE.md)；端到端手工验证见 [testing/manual-e2e-v2.1.md](../testing/manual-e2e-v2.1.md)。

## 1. 套件 → 覆盖映射

| 测试文件 | 覆盖对象 | 覆盖的关键性质 |
|----------|----------|----------------|
| [RngRelay.t.sol](../../contracts/test/RngRelay.t.sol) | RngRelay | VRF 请求→回调→开奖闭环、在途防重入、时间校验、非 coordinator 注入、awardDraw revert 时 try/catch 清零、`resetPendingRequest` 安全阀 |
| [Integration.t.sol](../../contracts/test/Integration.t.sol) | 全链路 | 端到端闭环（存款→收益→清算→开奖→领奖→赎回），Simple 与 Observation 两种 TWAB 各跑一遍 |
| [PrizePool.t.sol](../../contracts/test/PrizePool.t.sol) | PrizePool | 开奖权限/周期、3 档分布、重复领取防护、零供应、单用户全档、预算封顶 |
| [LiquidationPair.t.sol](../../contracts/test/LiquidationPair.t.sol) | LiquidationPair | 线性降价、奖币入池/yield 出金、可清算额上钳 |
| [ObservationTwabController.t.sol](../../contracts/test/ObservationTwabController.t.sol) | ObservationTwabController | 时间加权、历史点查询、环形覆盖二分、仅 vault 可写 |
| [TwabControllerBehavior.t.sol](../../contracts/test/TwabControllerBehavior.t.sol) | 两种 TWAB（共享行为） | TWAB 时间加权正确性、`getBalanceAt`、`onlyVault` 可写性（被 Simple/Observation 套件继承执行） |
| [AaveYieldVault.t.sol](../../contracts/test/AaveYieldVault.t.sol) | AaveYieldVault | 适配器 roundtrip、计息均摊、通胀攻击防护、市场校验 |
| [PrizeVault.t.sol](../../contracts/test/PrizeVault.t.sol) | PrizeVault | 零损失不变量、存取款、清算边界 |
| [Invariants.t.sol](../../contracts/test/Invariants.t.sol) | 全局不变量 1 & 2 | fuzz（256 runs/用例）：零损失 + 份额守恒 |
| [InvariantsHandler.t.sol](../../contracts/test/InvariantsHandler.t.sol) | 全局不变量 1/2/3 | handler 状态机 fuzz（256 runs/用例）：3 条不变量 × Simple/Observation 双实现，含 TWAB 历史只读追溯（已 mutator 校验非空） |
| [RoundingInvariants.t.sol](../../contracts/test/RoundingInvariants.t.sol) | 零损失（取整） | `RoundingMockERC4626` 回归真实收益源取整导致的零损失瞬时破缺；主网 fork 复现 delta=2 并验证 buffer 修复 |
| [ForkStataYield.t.sol](../../contracts/test/ForkStataYield.t.sol) | StataToken 主路径 | 主网 fork 验证官方 StataToken 存赎与收益可清算性（需 `BASE_RPC_URL`，默认 skip） |
| [SimpleTwabController.t.sol](../../contracts/test/SimpleTwabController.t.sol) | SimpleTwabController | 实现 A 的行为（继承 TwabControllerBehavior） |

## 2. fuzz / invariant 配置

- `Invariants.t.sol` 与 `InvariantsHandler.t.sol`：256 runs / 用例（Foundry 默认 invariant 配置，见 [contracts/foundry.toml](../../contracts/foundry.toml) `[invariant]`）。
- handler 状态机动作（InvariantsHandler）：`deposit` / `redeem` / `transferShares` / `fundPool` / `simulateYield` / `warpAndAwardDraw` / `claimPrize`，覆盖开奖前后的资金操作组合。

## 3. 已覆盖的不变量 → 测试对照

| 不变量 | 测试 |
|--------|------|
| A1 零损失 | Invariants fuzz、RoundingInvariants 回归、PrizeVault `test_no_loss_invariant`、Integration 终态、InvariantsHandler |
| A2 份额守恒 | Invariants fuzz `assertEq`、TwabControllerBehavior `test_only_vault_can_mutate`、InvariantsHandler |
| A3 TWAB 只读追溯 | InvariantsHandler `invariant_twabReadonlyHistory`（历史 claimable 快照断言）、TwabControllerBehavior、PrizePool `test_claim_then_cannot_reclaim` |

完整命题与代码保证见 [invariants.md](./invariants.md)。

## 4. 未覆盖 / 薄弱项（审计员请知悉）

以下**未做**或覆盖有限，不代表已知有问题，而是测试策略的边界：

| 项 | 状态 | 说明 |
|----|------|------|
| 形式化验证（Certora / 符号执行） | 未做 | 仅有 Foundry fuzz/unit/integration，无形式化证明 |
| Gas 优化审计 | 未做 | 未做 gas 基准与优化审查；开奖 `awardDraw` 循环 3 档、`getClaimableAmount` 两次 TWAB 查询，主网 gas 未 profiling |
| 经济 / MEV 建模 | 未做 | 未对清算博弈、抢跑、TVL 与中奖率的经济关系建模；TWAB 抗闪电存款在机制层成立但未做量化模拟 |
| 主网真实广播 | 未做 | 仅完成零资金 fork dry-run（[manual-e2e-v2.1.md §7.1](../testing/manual-e2e-v2.1.md)）；真实主网部署待 M1 审计后 |
| owner 恶意行为用例 | 未作为不变量测试 | `setDrawManager` 恶意替换的公平性风险已在 [attack-surface.md](./attack-surface.md) §6 与 [known-risks.md](./known-risks.md) R6 文档化，但未写成「应 revert」类测试（因为 M0 设计上 owner 有权这么做） |
| StataToken 主路径首充 seed 强制执行 | 仅警告 | 对外部 `YIELD_VAULT_ADDRESS`（StataToken）若 `totalSupply()==0`，部署脚本只打印 WARN，不强制 revert（[Deploy.s.sol#L173-L180](../../contracts/script/Deploy.s.sol#L173-L180)）；AaveYieldVault 适配器路径则强制 seed（R4） |
| 长期运行 / 多次开奖累积 | 有限 | Integration 跑 1 期；handler fuzz 跑多期但随机；未做「连续 N 期开奖后 `_reserve`/`_tierClaimed` 累积正确性」的定向压力测试 |
