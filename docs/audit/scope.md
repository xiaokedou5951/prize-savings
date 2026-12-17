# 审计范围（Scope）

> 本文件界定 M1 第三方审计的**合约范围**。审计员请以此为准，不在范围内的代码请勿计入发现。
> 生成基准：commit `1f4025e`（`main`，2026-12-11）。ABI、事件签名、部署地址以代码为单一事实源，本文不复制。

## 1. 审计目标

去中心化无损储蓄抽奖（No-Loss Lottery）合约层：用户本金永不损失，存款收益汇聚成奖池，按时间加权平均余额（TWAB）每日随机开奖。完整闭环：存款 → 赚取收益 → 清算注入奖池 → 每日开奖 → 派奖 → 随时赎回本金。

权威设计（冻结，只读）：[prd/prize-savings-lottery-design.md](../prd/prize-savings-lottery-design.md)。
系统总览与资金流：[architecture/overview.md](../architecture/overview.md)。
合约职责与开奖状态机：[architecture/contracts.md](../architecture/contracts.md)。

## 2. In-scope 合约（contracts/src/）

| 合约 | 文件 | 职责 |
|------|------|------|
| `PrizeVault` | [PrizeVault/PrizeVault.sol](../../contracts/src/PrizeVault/PrizeVault.sol) | ERC-4626 金库：存取款、资产投入底层收益源、暴露可清算 yield；份额余额全部委托 TWAB |
| `TwabERC20` | [PrizeVault/TwabERC20.sol](../../contracts/src/PrizeVault/TwabERC20.sol) | 份额代币抽象：`balanceOf/totalSupply/_update` 全部路由到 TwabController（份额不独立存储） |
| `PrizePool` | [PrizePool/PrizePool.sol](../../contracts/src/PrizePool/PrizePool.sol) | 每日开奖、3 档奖金、按 TWAB 抽样判定、预算封顶的主动领取 |
| `TwabController` | [TwabController/TwabController.sol](../../contracts/src/TwabController/TwabController.sol) | 抽象基类：`onlyVault` 权限与历史只读查询接口 |
| `SimpleTwabController` | [TwabController/SimpleTwabController.sol](../../contracts/src/TwabController/SimpleTwabController.sol) | TWAB 实现 A：追加式 checkpoint + 线性扫描 |
| `ObservationTwabController` | [TwabController/ObservationTwabController.sol](../../contracts/src/TwabController/ObservationTwabController.sol) | TWAB 实现 B：2^16 环形缓冲 + 二分，生产取向 |
| `LiquidationPair` | [LiquidationPair/LiquidationPair.sol](../../contracts/src/LiquidationPair/LiquidationPair.sol) | 周期内线性降价拍卖：奖币买走 yield，奖币直转入奖池 |
| `RngRelay` | [RngRelay/RngRelay.sol](../../contracts/src/RngRelay/RngRelay.sol) | Chainlink VRF v2.5 consumer：请求随机数，回调中调 `PrizePool.awardDraw`；唯一 drawManager |
| `AaveYieldVault` | [PrizeVault/AaveYieldVault.sol](../../contracts/src/PrizeVault/AaveYieldVault.sol) | 收益源回退适配器：仅当无官方 StataToken 时使用；包装 Aave V3 头寸为 ERC-4626，含首充通胀攻击防护 |

配套库（随 TWAB 实现一并审计）：[libraries/ObservationLib.sol](../../contracts/src/libraries/ObservationLib.sol)、[libraries/TwabLibObservation.sol](../../contracts/src/libraries/TwabLibObservation.sol)、[libraries/TwabLibSimple.sol](../../contracts/src/libraries/TwabLibSimple.sol)。

接口定义（[interfaces/](../../contracts/src/interfaces/)）无逻辑，仅作签名参考，不计入发现。

## 3. 显式 Out-of-scope

| 类别 | 内容 | 原因 |
|------|------|------|
| 空占位目录 | `contracts/src/Claimer/`、`VaultFactory/`、`RngRelayAuction/` | 仅含 `.gitkeep`，M2/M3 才实现，当前无代码 |
| 测试 mock | `contracts/src/mocks/`（`MockERC20`、`MockERC4626`、`MockAToken`、`MockAavePool`、`RoundingMockERC4626`） | 仅本地链/测试用，不上生产 |
| 第三方依赖 | `contracts/lib/`（forge-std、openzeppelin-contracts v5、chainlink-evm） | 上游各自审计，本次不重复 |
| 部署脚本 | `contracts/script/Deploy.s.sol` | 非运行时代码；但其 rounding buffer 播种与首充 seed 逻辑在 [known-risks.md](./known-risks.md) 与 [invariants.md](./invariants.md) 中被引用 |
| 非合约模块 | `frontend/`、`keeper/`、`subgraph/`、`packages/contracts` | 前端/机器人/索引/SDK 不在本次合约审计范围 |

## 4. 目标链与部署

- **已部署验证**：Base Sepolia（chainId 84532），9 合约，YvType=stata，真实 VRF v2.5 回调开奖通过（见 [project-status.md](../project-status.md) §2.2 与 [testing/manual-e2e-v2.1.md](../testing/manual-e2e-v2.1.md) §7.2）。
- **主网**：尚未部署（M1，待审计通过）。仅做过零资金 fork dry-run（[manual-e2e-v2.1.md](../testing/manual-e2e-v2.1.md) §7.1）。
- **部署地址 SSOT**：[packages/contracts/deployments/](../../packages/contracts/deployments/)（`<chainId>.json`，含 31337 与 84532）与 `getDeployment()`——审计员核对地址时以此为准，本文不复制。
- 部署配置矩阵（环境变量 → 实现选择）见 [architecture/deployment.md](../architecture/deployment.md)。

## 5. 构建与依赖版本

- 编译器：Solidity `^0.8.24`，`optimizer=true / runs=200 / evm_version=cancun`（[contracts/foundry.toml](../../contracts/foundry.toml)）。
- 依赖（钉死，见 [contracts/install-deps.sh](../../contracts/install-deps.sh)）：`forge-std@v1.9.6`、`openzeppelin-contracts@v5.0.0`、`chainlink-evm@contracts-v1.5.0`（即 @chainlink/contracts 1.5.0）。
- 构建/测试命令：见 [README.md](./README.md)。
