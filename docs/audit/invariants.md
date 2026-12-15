# 不变量（Invariants）

> 形式化命题 + 代码保证机制（精确到文件:行）+ 破坏后果 + 测试证据。所有 per-contract 命题均已在写本文时核对源码。行号随提交漂移，以代码为准。
> 测试基线：`forge test --root contracts` → **61 passed / 0 failed / 1 skipped**（14 套件，生成时 commit `1f4025e`）。

## A. 三条全局不变量（PRD 7.3）

### A1. 零损失：`PrizeVault.totalAssets() >= PrizeVault.totalSupply()`

- **命题**：任意时点，金库底层资产总值不小于已发行份额（本金永不损失）。
- **代码保证**：
  - 份额与资产 1:1 恒等换算：[PrizeVault.sol#L55-L61](../../contracts/src/PrizeVault/PrizeVault.sol#L55-L61) `_convertToShares`/`_convertToAssets` 恒等映射，收益不摊回份额。
  - 收益只增加资产不铸造份额：[PrizeVault.sol#L48-L51](../../contracts/src/PrizeVault/PrizeVault.sol#L48-L51) `totalAssets()` = `yieldVault.convertToAssets(balance) + loose`，收益体现为底层价值增长。
  - 清算只取走超额：[PrizeVault.sol#L64-L68](../../contracts/src/PrizeVault/PrizeVault.sol#L64-L68) `liquidatableBalanceOf()` = `assets > supply + yieldBuffer ? assets - supply - yieldBuffer : 0`。
  - **舍入缓冲**：真实 ERC-4626 收益源（StataToken / 适配器）存/取向下取整可能瞬时使 `totalAssets < totalSupply`；部署脚本向金库直接转 loose USDC 播种 buffer（默认 5 USDC，[Deploy.s.sol#L42-L43](../../contracts/script/Deploy.s.sol#L42-L43)、[#L208-L227](../../contracts/script/Deploy.s.sol#L208-L227)）吸收尘。这是缓解而非消除，残余风险见 [known-risks.md](./known-risks.md) R1。
- **破坏后果**：用户赎回时 `_pullAssets` 凑不够 → 赎回 revert（本金暂时不可取回，非被盗）；严重时存款者本金被清算者分走。
- **测试证据**：[Invariants.t.sol](../../contracts/test/Invariants.t.sol) 两个 fuzz；[RoundingInvariants.t.sol](../../contracts/test/RoundingInvariants.t.sol) 取整回归（主网 fork 复现 delta=2 并验证 buffer 修复）；[PrizeVault.t.sol](../../contracts/test/PrizeVault.t.sol) `test_no_loss_invariant`；[Integration.t.sol](../../contracts/test/Integration.t.sol) 终态 `assertGe`；[InvariantsHandler.t.sol](../../contracts/test/InvariantsHandler.t.sol) handler 状态机 fuzz（256 runs）。

### A2. 份额守恒：`TwabController.totalSupply() == PrizeVault.totalSupply()`

- **命题**：TWAB 控制器记录的总份额恒等于金库发行的总份额，无双写漂移。
- **代码保证**：
  - 份额不独立存储：[TwabERC20.sol#L16-L33](../../contracts/src/PrizeVault/TwabERC20.sol#L16-L33) `balanceOf`/`totalSupply` 直接读 `twabController`，`_update` 是唯一写入口（mint/burn/transfer 全路由到 controller）。
  - 写入口仅 vault 可触发：[TwabController.sol#L17-L20](../../contracts/src/TwabController/TwabController.sol#L17-L20) `onlyVault` 修饰器；mint/burn/transfer 由金库经 ERC4626 的 `_mint`/`_burn` 间接触发。
  - 消费方消歧：[PrizeVault.sol#L93-L107](../../contracts/src/PrizeVault/PrizeVault.sol#L93-L107) `balanceOf`/`totalSupply`/`_update` override 均指向 TwabERC20。
- **破坏后果**：开奖分母（totalTwab）与实际份额不一致 → 中奖概率偏离 TWAB、奖金分配错误。
- **测试证据**：[Invariants.t.sol](../../contracts/test/Invariants.t.sol) `assertEq` 双断言；[TwabControllerBehavior.t.sol](../../contracts/test/TwabControllerBehavior.t.sol) `test_only_vault_can_mutate`；[InvariantsHandler.t.sol](../../contracts/test/InvariantsHandler.t.sol)。

### A3. TWAB 只读追溯：`awardDraw` 后存取款不改变历史 draw 的中奖结果

- **命题**：某期 draw 开奖后，后续任何存款/赎回/转账都不能改变该期已固化的中奖判定（`getClaimableAmount` 对该 draw 结果恒定）。
- **代码保证**：
  - draw 固化后不可变：[PrizePool.sol#L121-L127](../../contracts/src/PrizePool/PrizePool.sol#L121-L127) `awardDraw` 一次性写入 `_draws[drawId]`（start/end/randomNumber）、`_drawAmount`、`_prizeSize`，之后无任何函数覆写这些 mapping。
  - 领取金额只对历史区间计算：[PrizePool.sol#L139-L154](../../contracts/src/PrizePool/PrizePool.sol#L139-L154) `getClaimableAmount` 用 `twabController.getTwabBetween(winner, draw.drawStart, draw.drawEnd)` 与 `getAverageTotalSupplyBetween(draw.drawStart, draw.drawEnd)`——区间在开奖时已固定。
  - TWAB 历史只追加不修改：余额变更通过 `increaseBalance`/`decreaseBalance`/`transfer` 在**当前时间**追加 observation（[ObservationTwabController.sol#L23-L39](../../contracts/src/TwabController/ObservationTwabController.sol#L23-L39)），历史 observation 的值与时间戳不变，故对过去区间的插值结果不变。Simple 实现同理（追加 checkpoint）。
- **破坏后果**：开奖后大额存款可操纵历史中奖结果 → 公平性破产。
- **测试证据**：[InvariantsHandler.t.sol](../../contracts/test/InvariantsHandler.t.sol) `invariant_twabReadonlyHistory`（开奖后存/取/转/领奖，对历史 draw 的 claimable 快照做断言，256 runs × Simple/Observation 双实现）；[TwabControllerBehavior.t.sol](../../contracts/test/TwabControllerBehavior.t.sol) `test_twab_time_weighted` / `test_getBalanceAt`；[PrizePool.t.sol](../../contracts/test/PrizePool.t.sol) `test_claim_then_cannot_reclaim`；[Integration.t.sol](../../contracts/test/Integration.t.sol) 双 TWAB 闭环。

## B. Per-contract 不变量

### B1. PrizePool

| 命题 | 代码保证 | 破坏后果 |
|------|----------|----------|
| 单档累计领取 ≤ 该档预算 `tierBudget` | [PrizePool.sol#L168-L170](../../contracts/src/PrizePool/PrizePool.sol#L168-L170) `claimPrize` 内 `amount = min(amount, tierBudget - _tierClaimed)` | 某档超发 → 耗尽 `_reserve` → 后续档/期无法领奖 |
| `Σ tierBudget == drawAmount`，故 `_reserve` 不会下溢 | 三档 fraction 之和 = 6e17+25e16+15e16 = 1e18（[#L81-L86](../../contracts/src/PrizePool/PrizePool.sol#L81-L86)）；`tierBudget = _prizeSize * _prizeCount`，`_prizeSize = drawAmount * tierFraction / (_prizeCount * SCALE)`（[#L124](../../contracts/src/PrizePool/PrizePool.sol#L124)）→ Σ = drawAmount；每笔 claim 的 `_reserve -= amount`（[#L175](../../contracts/src/PrizePool/PrizePool.sol#L175)）累计不超过本期 `drawAmount`（[#L126](../../contracts/src/PrizePool/PrizePool.sol#L126)） | Solidity 0.8 下溢 revert → 领奖卡死 |
| `prizeToken.balanceOf(PrizePool) >= _reserve` | 奖币唯一流出路径是 `claimPrize` 的 `safeTransfer`（[#L176](../../contracts/src/PrizePool/PrizePool.sol#L176)），且同步 `_reserve -= amount`；流入（清算注入、直接捐赠）只增 `balanceOf` 不动 `_reserve`；`awardDraw` 时 `drawAmount = balanceOf - _reserve`（[#L119](../../contracts/src/PrizePool/PrizePool.sol#L119)）随后 `_reserve += drawAmount` 使两者对齐 | `awardDraw` L119 下溢 revert → 无法开奖 |
| 防重复领取 | `_claimed[drawId][tier][winner]` 检查（[#L163](../../contracts/src/PrizePool/PrizePool.sol#L163)）→ 置位（[#L173](../../contracts/src/PrizePool/PrizePool.sol#L173)） | 同一 winner/tier/draw 重复领 → 超发 |
| 奖金只发给 `winner` 本人 | `claimPrize(winner,...)` 的 `safeTransfer(winner, amount)`（[#L176](../../contracts/src/PrizePool/PrizePool.sol#L176)），任意地址可代领但资金直达 winner | 代领者截留奖金 |

### B2. PrizeVault

| 命题 | 代码保证 | 破坏后果 |
|------|----------|----------|
| `liquidatableBalanceOf` 只暴露超过「本金 + buffer」的收益 | [PrizeVault.sol#L64-L68](../../contracts/src/PrizeVault/PrizeVault.sol#L64-L68) | 清算者转走本金 → 零损失破缺 |
| `transferTokensOut` 仅 `liquidationPair` 可调 | `onlyLiquidationPair` 修饰器（[#L30-L33](../../contracts/src/PrizeVault/PrizeVault.sol#L30-L33)、[#L74](../../contracts/src/PrizeVault/PrizeVault.sol#L74)）；`liquidationPair` 由 owner 设置（[#L83-L85](../../contracts/src/PrizeVault/PrizeVault.sol#L83-L85)） | 任意地址抽走金库资产 |
| 赎回转出量受底层可赎回额钳制 | `_pullAssets`（[#L134-L144](../../contracts/src/PrizeVault/PrizeVault.sol#L134-L144)）用 `maxRedeem` 上限 + `previewWithdraw` 取整，不足时只用 loose 余额兜底；不够则 `safeTransfer` revert（不部分兑付） | 见 known-risks R2（流动性 DoS） |

### B3. RngRelay

| 命题 | 代码保证 | 破坏后果 |
|------|----------|----------|
| 随机数只能来自 VRF 回调 | `awardDraw` 仅在 `fulfillRandomWords`（[RngRelay.sol#L70-L81](../../contracts/src/RngRelay/RngRelay.sol#L70-L81)）中调用；该函数是 `VRFConsumerBaseV2Plus` 的 internal override，入口 `rawFulfillRandomWords` 带 `onlyCoordinator` 守卫（基类保证）。owner 的 `resetPendingRequest`（[#L85-L88](../../contracts/src/RngRelay/RngRelay.sol#L85-L88)）只清在途标记，**不注入随机数** | owner/keeper 自选随机数 → 操纵中奖者（公平性破坏）；残余中心化风险见 [attack-surface.md](./attack-surface.md) §owner |
| 在途请求互斥 | `requestDraw` 在 `pendingRequestId != 0` 时 revert（[#L50](../../contracts/src/RngRelay/RngRelay.sol#L50)）；请求后置位（[#L65](../../contracts/src/RngRelay/RngRelay.sol#L65)），回调清零（[#L73](../../contracts/src/RngRelay/RngRelay.sol#L73)） | 连开多笔导致 drawId 跳号 / 订阅浪费 |
| 回调失败不永久卡死 | `try awardDraw ... catch`（[#L76-L80](../../contracts/src/RngRelay/RngRelay.sol#L76-L80)）：即使 `awardDraw` revert 也清零 `pendingRequestId` 并 emit `DrawFailed` | 一次失败后永远无法再开奖 |

### B4. TwabController（两种实现共用）

| 命题 | 代码保证 | 破坏后果 |
|------|----------|----------|
| 仅 `vault` 可写（mint/burn/transfer） | `onlyVault`（[TwabController.sol#L17-L20](../../contracts/src/TwabController/TwabController.sol#L17-L20)）；实现类 mint/burn/transfer 均带此修饰（[ObservationTwabController.sol#L23-L39](../../contracts/src/TwabController/ObservationTwabController.sol#L23-L39)） | 任意地址伪造余额 → 窃取中奖概率 |
| `setVault` 单向交接，旧 vault 永久失权 | [TwabController.sol#L27-L30](../../contracts/src/TwabController/TwabController.sol#L27-L30)：仅当前 `vault` 可调用，无回退路径 | 旧 vault 重新获得写权限篡改历史 |
| 历史查询参数校验 | `start > end` revert（[TwabController.sol#L33-L34](../../contracts/src/TwabController/TwabController.sol#L33-L34)、[#L38-L39](../../contracts/src/TwabController/TwabController.sol#L38-L39)） | 越界/反向查询得错误 TWAB |

### B5. LiquidationPair

| 命题 | 代码保证 | 破坏后果 |
|------|----------|----------|
| 全部参数 immutable，无 owner 函数 | [LiquidationPair.sol#L18-L27](../../contracts/src/LiquidationPair/LiquidationPair.sol#L18-L27) | 部署后参数被篡改 |
| 清算量不超过可清算余额 | `swapExactAmountOut` 截断 `amountOut` 到 `available`（[#L97-L99](../../contracts/src/LiquidationPair/LiquidationPair.sol#L97-L99)），余额 0 直接返回 0 | 透支金库本金 |
| 奖币直转奖池，不经 LP 合约托管 | `tokenIn.safeTransferFrom(msg.sender, prizePool, amountIn)`（[#L103](../../contracts/src/LiquidationPair/LiquidationPair.sol#L103)） | LP 截留奖币 |
| 价格周期末归零，yield 迟早被清算 | `_price` 线性衰减到 0（[#L68-L72](../../contracts/src/LiquidationPair/LiquidationPair.sol#L68-L72)） | 收益永久锁定无法注入奖池 |

### B6. AaveYieldVault（仅回退路径）

| 命题 | 代码保证 | 破坏后果 |
|------|----------|----------|
| aToken 底层必须等于金库资产 | 构造期校验（[AaveYieldVault.sol#L49-L51](../../contracts/src/PrizeVault/AaveYieldVault.sol#L49-L51)） | 记账/赎回口径错乱 |
| 首充通胀攻击防护：汇率抬升后 1 单位资产换不到份额则拒绝 | `shares == 0` revert（[#L64](../../contracts/src/PrizeVault/AaveYieldVault.sol#L64)）+ 部署脚本首充 seed 到死地址（[Deploy.s.sol#L191-L194](../../contracts/script/Deploy.s.sol#L191-L194)） | 攻击者先存抬升汇率，后存者本金变捐赠 |

> StataToken 主路径（[ADR-0005](../decisions/ADR-0005-yield-source-stata-first.md)）：资金面零新增自研代码，直接持有官方已审计 ERC-4626；若指定的 `YIELD_VAULT_ADDRESS` 是全新金库（`totalSupply()==0`），部署脚本会打印警告提示先 seed（[Deploy.s.sol#L173-L180](../../contracts/script/Deploy.s.sol#L173-L180)）——残余风险见 [known-risks.md](./known-risks.md) R4。
