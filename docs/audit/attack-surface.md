# 攻击面分析（Attack Surface）

> 面向审计员的信任边界、角色权力、资金入口与漏洞分类自查。行号以生成时 commit `1f4025e` 为准，以代码为准。

## 1. 信任边界

```mermaid
flowchart LR
    User[用户 / 任意地址] -- deposit/withdraw/claimPrize --> PV[PrizeVault]
    User -- requestDraw --> RR[RngRelay]
    User -- swapExactAmountOut --> LP[LiquidationPair]
    PV -- mint/burn/transfer --> TW[TwabController]
    LP -- transferTokensOut --> PV
    LP -- 奖币直转 --> PP[PrizePool]
    RR -- awardDraw(randomNumber) --> PP
    PP -- getTwabBetween (只读) --> TW
    PV -- deposit/redeem --> YV[yieldVault<br/>StataToken / AaveYieldVault]
    VRF[Chainlink VRF Coordinator] -- fulfillRandomWords --> RR
    OWN[owner] -- setXxx --> PV & PP & RR
```

信任假设（审计时请确认这些前提在目标部署中成立）：
- `yieldVault` 为 **immutable**（[PrizeVault.sol#L23](../../contracts/src/PrizeVault/PrizeVault.sol#L23)），部署后不可换；主路径用官方已审计的 StataToken。
- `twabController`、`prizeToken` 为 immutable（[PrizePool.sol#L19-L20](../../contracts/src/PrizePool/PrizePool.sol#L19-L20)）。
- `RngRelay` 的 VRF coordinator 在构造期注入（[RngRelay.sol#L40](../../contracts/src/RngRelay/RngRelay.sol#L40)），基类 `rawFulfillRandomWords` 带 `onlyCoordinator`。
- Chainlink VRF 是可信随机源（外部信任）。

## 2. 角色与特权函数矩阵

> 安全红线：**任何角色都不能冻结或挪用用户本金**。下表逐项核对。

| 角色 | 可调函数 | 能做什么 | 不能做什么（红线核对） |
|------|----------|----------|------------------------|
| **PrizePool owner** | `setDrawManager`（[PrizePool.sol#L183](../../contracts/src/PrizePool/PrizePool.sol#L183)） | 更换开奖者 | 接触不到奖币；无暂停/提款函数；**但可影响公平性**（见 §5） |
| **PrizeVault owner** | `setLiquidationPair`（[#L83](../../contracts/src/PrizeVault/PrizeVault.sol#L83)）、`setYieldBuffer`（[#L87](../../contracts/src/PrizeVault/PrizeVault.sol#L87)） | 更换清算对、调整 yield buffer 大小 | 不能转移用户资产；不能改兑换率（恒等映射）；转出量始终受 `liquidatableBalanceOf` 上钳 |
| **RngRelay owner** | `resetPendingRequest`（[RngRelay.sol#L85](../../contracts/src/RngRelay/RngRelay.sol#L85)）、`setKeyHash`/`setSubId`/`setRequestConfirmations`/`setCallbackGasLimit`（[#L90-L108](../../contracts/src/RngRelay/RngRelay.sol#L90-L108)） | 清卡在途请求、改 VRF 参数 | 不能注入随机数（`resetPendingRequest` 只清标记）；不能动资金 |
| **drawManager**（RngRelay） | `awardDraw`（[PrizePool.sol#L110](../../contracts/src/PrizePool/PrizePool.sol#L110)） | 回调中开奖，随机数来自 VRF | 不能决定中奖者（VRF 随机数只作种子）；不能动资金 |
| **liquidationPair** | `transferTokensOut`（[PrizeVault.sol#L71](../../contracts/src/PrizeVault/PrizeVault.sol#L71)） | 从金库转出可清算 yield | 转出量受 `liquidatableBalanceOf` 上钳（[LiquidationPair.sol#L97-L99](../../contracts/src/LiquidationPair/LiquidationPair.sol#L97-L99) 截断） |
| **TwabController vault** | `mint`/`burn`/`transfer`（[ObservationTwabController.sol#L23-L39](../../contracts/src/TwabController/ObservationTwabController.sol#L23-L39)） | 写份额 | `setVault` 交接后旧 vault 永久失权（[TwabController.sol#L27-L30](../../contracts/src/TwabController/TwabController.sol#L27-L30)），无回退 |
| **任意地址** | `deposit`/`withdraw`/`redeem`（ERC-4626）、`requestDraw`、`swapExactAmountOut`、`claimPrize(winner,...)` | 存/赎、触发开奖、清算、代领 | 奖金只 `safeTransfer` 给 `winner` 本人（[PrizePool.sol#L176](../../contracts/src/PrizePool/PrizePool.sol#L176)）；代领者无法截留 |

**结论**：红线「owner / 任何角色不能冻结或挪用用户本金」成立。但存在 **owner 影响公平性** 的残余中心化风险（见 §5）。

## 3. Immutable vs Owner-settable 参数

| 参数 | 位置 | 部署后 | 影响 |
|------|------|--------|------|
| `yieldVault` | [PrizeVault.sol#L23](../../contracts/src/PrizeVault/PrizeVault.sol#L23) | immutable | 资金去向，锁死 |
| `twabController` | [TwabERC20.sol#L10](../../contracts/src/PrizeVault/TwabERC20.sol#L10) / PrizePool | immutable | 份额记账，锁死 |
| `prizeToken` / `drawPeriodSeconds` / `drawPeriodOffset` | [PrizePool.sol#L19-L23](../../contracts/src/PrizePool/PrizePool.sol#L19-L23) | immutable | 奖币与开奖周期，锁死 |
| LiquidationPair 全部参数 | [LiquidationPair.sol#L18-L27](../../contracts/src/LiquidationPair/LiquidationPair.sol#L18-L27) | immutable | 清算定价，锁死 |
| RngRelay `_prizePool` / coordinator | [RngRelay.sol#L16](../../contracts/src/RngRelay/RngRelay.sol#L16) / constructor | immutable | 开奖目标与 VRF 入口，锁死 |
| `drawManager` | [PrizePool.sol#L25](../../contracts/src/PrizePool/PrizePool.sol#L25) | **owner 可改** | 公平性（见 §5） |
| `liquidationPair` | [PrizeVault.sol#L24](../../contracts/src/PrizeVault/PrizeVault.sol#L24) | **owner 可改** | 清算者/收益分配时点，不碰本金 |
| `yieldBuffer` | [PrizeVault.sol#L25](../../contracts/src/PrizeVault/PrizeVault.sol#L25) | **owner 可改** | 可清算门槛；设过大→收益锁定不流动，设为 0→取整风险（R1），不碰本金 |
| RngRelay `keyHash`/`subId`/`confirmations`/`callbackGasLimit` | [RngRelay.sol#L22-L25](../../contracts/src/RngRelay/RngRelay.sol#L22-L25) | **owner 可改** | VRF 可用性，不碰资金/随机数 |

## 4. 资金流入口清单（按合约）

| 入口 | 方向 | 关键约束 |
|------|------|----------|
| `PrizeVault._deposit` | 资产入 → yieldVault → 铸份额 | 1:1 恒等份额；`forceApprove(yieldVault, assets)` 后 `deposit` |
| `PrizeVault._withdraw` | 烧份额 → 从 yieldVault 赎回 → 资产出给 receiver | `_burn` 在外部调用之前（CEI）；不足则 revert 不部分兑付 |
| `PrizeVault.transferTokensOut` | 金库底层资产出给清算者 | `onlyLiquidationPair`；量受 `liquidatableBalanceOf` 上钳 |
| `LiquidationPair.swapExactAmountOut` | 清算者奖币 → PrizePool；金库 yield → 清算者 | 量截断到可用余额；奖币直转 Pool 不经 LP 托管 |
| `PrizePool.awardDraw` | 无资金转移，仅记账 | `onlyDrawManager`；到点校验；固化 draw 状态 |
| `RngRelay.fulfillRandomWords` | VRF 回调 → 调 awardDraw | `onlyCoordinator`；try/catch 防卡死 |
| `PrizePool.claimPrize` | 奖币出给 winner | 防重复领取；单档预算封顶；记账在转账之前（CEI） |

## 5. 漏洞分类自查

### 5.1 重入（Reentrancy）

> **重要事实**：全仓**未使用 `ReentrancyGuard`**（已 grep 确认），OZ `ERC4626` 基类也**不内置**重入守卫。安全性依赖 **CEI（checks-effects-interactions）顺序 + 外部合约为 immutable 的信任前提**。审计员请逐项核实无遗漏路径。

| 函数 | 外部调用位置 | 关键状态变更位置 | CEI 是否成立 | 说明 |
|------|-------------|------------------|--------------|------|
| `PrizeVault._withdraw` | `_pullAssets`（yieldVault.redeem）与 `safeTransfer` 在 [L128-L129](../../contracts/src/PrizeVault/PrizeVault.sol#L128-L129) | `_burn(owner, shares)` 在 [L127](../../contracts/src/PrizeVault/PrizeVault.sol#L127)，**先于**外部调用 | ✅ | 重入时份额已烧，无法双重赎回 |
| `PrizePool.claimPrize` | `safeTransfer(winner)` 在 [L176](../../contracts/src/PrizePool/PrizePool.sol#L176) | `_claimed`/`_tierClaimed`/`_reserve` 记账在 [L173-L175](../../contracts/src/PrizePool/PrizePool.sol#L173-L175)，**先于**转账 | ✅ | 重入同一 draw/tier/winner 时 `_claimed` 已置位 → revert |
| `PrizeVault._deposit` | `yieldVault.deposit` 在 [L115](../../contracts/src/PrizeVault/PrizeVault.sol#L115) | `_mint` 在 [L116](../../contracts/src/PrizeVault/PrizeVault.sol#L116)，**晚于**外部调用 | ⚠️ 非严格 CEI，但安全 | 份额恒等映射（[L55-L61](../../contracts/src/PrizeVault/PrizeVault.sol#L55-L61)），无汇率可操纵；`yieldVault` immutable 且受信任；重入无法提取超过已存本金的资产 |
| `LiquidationPair.swapExactAmountOut` | `safeTransferFrom` [L103](../../contracts/src/LiquidationPair/LiquidationPair.sol#L103) → `transferTokensOut` [L104](../../contracts/src/LiquidationPair/LiquidationPair.sol#L104) | LP 无状态（全 immutable） | ✅ 无状态可重入 | 每笔独立定价并受 `liquidatableBalanceOf` 截断，无交叉补贴 |
| `RngRelay.fulfillRandomWords` | `_prizePool.awardDraw` 在 [L76](../../contracts/src/RngRelay/RngRelay.sol#L76) | `pendingRequestId = 0` 在 [L73](../../contracts/src/RngRelay/RngRelay.sol#L73)，先于 awardDraw | ✅ | try/catch 兜底；awardDraw 不回调 RngRelay |

**残余风险**：依赖「`yieldVault` 不可恶意」的信任前提（immutable 但部署时由 owner 选择地址）。若部署时误接恶意 ERC-4626，`_deposit` 非严格 CEI 的顺序可能被利用——这是部署配置风险，非代码漏洞。残余风险登记为 [known-risks.md](./known-risks.md) R5。

### 5.2 舍入（Rounding）

- `PrizeVault` 份额恒等映射无舍入；舍入来自底层 `yieldVault`（`convertToAssets`/`previewWithdraw` 向下取整）。
- `_pullAssets`（[PrizeVault.sol#L134-L144](../../contracts/src/PrizeVault/PrizeVault.sol#L134-L144)）用 `previewWithdraw` 取份额，可能赎回略少于 target → 靠 loose 余额兜底，仍不够则 revert。
- 缓解：部署脚本播种 yield buffer（默认 5 USDC）吸收尘（[Deploy.s.sol#L42-L43](../../contracts/script/Deploy.s.sol#L42-L43)）。
- 详见 [invariants.md](./invariants.md) A1 与 [known-risks.md](./known-risks.md) R1。

### 5.3 闪电贷 / 闪电存款（Flash deposit）

- 中奖概率正比 TWAB（时间加权平均余额），开奖用固定历史区间 `[drawStart, drawEnd]` 的平均（[PrizePool.sol#L142-L145](../../contracts/src/PrizePool/PrizePool.sol#L142-L145)）。
- 单区块内存入再取出，对整个 draw 周期的 TWAB 贡献趋近于 0 → 无法套利。
- `awardDraw` 到点校验（[#L112](../../contracts/src/PrizePool/PrizePool.sol#L112)）+ draw 固化，开奖后操作不影响历史结果（不变量 A3）。

### 5.4 访问控制

- `onlyOwner`（OZ Ownable）：见 §2 矩阵。
- `onlyDrawManager`（[PrizePool.sol#L67-L70](../../contracts/src/PrizePool/PrizePool.sol#L67-L70)）：仅开奖。
- `onlyLiquidationPair`（[PrizeVault.sol#L30-L33](../../contracts/src/PrizeVault/PrizeVault.sol#L30-L33)）：仅清算转出。
- `onlyVault`（[TwabController.sol#L17-L20](../../contracts/src/TwabController/TwabController.sol#L17-L20)）：仅份额写入。
- VRF `onlyCoordinator`：基类保证，审计员可核对 `@chainlink/contracts` 源码。
- 无 `pause` / 黑名单 / 提款函数 → 无冻结用户资金的路径。

### 5.5 Front-running / MEV / 可组合性

- `requestDraw` permissionless 到点可触发（[RngRelay.sol#L49](../../contracts/src/RngRelay/RngRelay.sol#L49)）：抢跑者先请求不影响公平（随机数来自 VRF，非请求者）。
- `swapExactAmountOut` permissionless：荷兰拍价格随时间衰减，抢跑在高价买入是其自身成本，不损害他人；无优先清算权设计（M0）。
- `claimPrize` 无过期、无 gas 补贴（M0 无 Claimer，见 scope out-of-scope）：中奖者需自行 gas 领取，无人代领则奖金滞留 `_reserve`（不丢失，永久可领）。

## 6. owner 公平性中心化风险（重点）

**红线（资金安全）成立**，但存在以下**公平性**残余风险，审计员应知悉并评估是否接受：

1. **`PrizePool.setDrawManager`（owner）可更换开奖者**：新 drawManager 可调 `awardDraw(任意 randomNumber)`（[PrizePool.sol#L110-L113](../../contracts/src/PrizePool/PrizePool.sol#L110-L113) 仅校验 `onlyDrawManager` 与到点，不校验随机数来源）。即 owner 理论上可把 drawManager 换成自选合约/EOA，注入可预测随机数操纵中奖者。
   - 当前缓解：部署后 drawManager 设为 `RngRelay`，其 `awardDraw` 调用只能来自 VRF 回调。但 owner 可随时 `setDrawManager` 换掉它。
   - 影响：**不盗刷、不冻结资金**，但可破坏「中奖公平/不可预测」。
2. **RngRelay owner setter** 可改 keyHash/subId 等，影响 VRF 可用性（liveness），但不能预测随机数。
3. **M0 接受**：单 owner 模型（部署者即 owner）。**M1 建议**：评估 `setDrawManager` 加 timelock、或将 drawManager 在部署后固化为不可变（renounce ownership / 两阶段）、owner 改多签。

该风险不阻塞 M0 测试网，但主网上线前应决策。残余等级：中（公平性，非资金安全）。
