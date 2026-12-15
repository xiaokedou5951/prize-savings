# 已知风险与残余风险（Known Risks）

> 汇总 PRD §10.2、各 ADR、测试中暴露的问题，落到代码行级。**残余等级**指当前缓解后剩余的风险（高/中/低），仅作内部与审计沟通，不代表已修复。资金安全类与公平性/可用性类分开看。

## 风险登记表

| 编号 | 风险 | 类别 | 缓解 | 残余等级 | 代码位置 / 备注 |
|------|------|------|------|----------|-----------------|
| **R1** | 真实 ERC-4626 收益源（StataToken / AaveYieldVault）存/取向舍入，使 `totalAssets()` 瞬时 `< totalSupply()`，零损失不变量瞬时破缺，全额赎回可能 revert | 资金安全 | 部署脚本向 PrizeVault 直接转 loose USDC 播种 yield buffer（默认 5 USDC）吸收尘；`RoundingInvariants.t.sol` 主网 fork 复现 delta=2 并验证 buffer 修复 | **中** | [Deploy.s.sol#L42-L43](../../contracts/script/Deploy.s.sol#L42-L43)、[#L208-L227](../../contracts/script/Deploy.s.sol#L208-L227)；[invariants.md](./invariants.md) A1。buffer 耗尽（极端取整累积）仍可能破缺 |
| **R2** | 底层收益源流动性枯竭时 `yieldVault.redeem` revert → `PrizeVault._withdraw` 赎回失败 → 用户本金暂时不可取回 | 可用性（DoS，非被盗） | 主路径用 Aave StataToken（流动性深）；`_pullAssets` 不足时 revert 不部分兑付，资金留在合约不丢失 | **低**（主网）/ 中（小市场） | [PrizeVault.sol#L134-L144](../../contracts/src/PrizeVault/PrizeVault.sol#L134-L144)；[AaveYieldVault.sol NatSpec L30-L31](../../contracts/src/PrizeVault/AaveYieldVault.sol#L30-L31)；PRD §10.2 收益源风险 |
| **R3** | Chainlink VRF 订阅余额耗尽 / 回调 gas 不足 → `fulfillRandomWords` 失败 → 开奖停摆 | 可用性（liveness） | `RngRelay` try/catch 使 `awardDraw` 失败也清零 `pendingRequestId`，不永久卡死；`resetPendingRequest` 安全阀让 owner 清在途标记后重注资重试；keeper 监控告警 | **中** | [RngRelay.sol#L75-L88](../../contracts/src/RngRelay/RngRelay.sol#L75-L88)；属 liveness 风险，非资金/公平安全风险 |
| **R4** | 指定的 StataToken（`YIELD_VAULT_ADDRESS`）若是**全新金库**（`totalSupply()==0`），存在首充通胀攻击窗口：攻击者先存抬升汇率，后存者本金变捐赠 | 资金安全 | 部署脚本检测到 `totalSupply()==0` 时打印警告，提示部署者先 seed（份额发死地址）再开放存款；AaveYieldVault 适配器路径强制首充 seed 到死地址 | **中**（仅当用全新 StataToken） | [Deploy.s.sol#L173-L180](../../contracts/script/Deploy.s.sol#L173-L180)、[#L191-L194](../../contracts/script/Deploy.s.sol#L191-L194)；[AaveYieldVault.sol#L64](../../contracts/src/PrizeVault/AaveYieldVault.sol#L64)；ADR-0005 |
| **R5** | `PrizeVault._deposit` 的 `_mint` 在 `yieldVault.deposit` 外部调用**之后**（非严格 CEI）；若部署时误接恶意 ERC-4626 作为 `yieldVault`，可能被重入利用 | 资金安全（配置风险） | `yieldVault` 为 immutable，部署后主网无法更换；主路径指定官方已审计 StataToken；部署脚本校验 `yieldVault.asset() == usdc`（[Deploy.s.sol#L169-L171](../../contracts/script/Deploy.s.sol#L169-L171)）防接错资产，但不校验 vault 代码善恶 | **低**（正确部署时） | [PrizeVault.sol#L111-L118](../../contracts/src/PrizeVault/PrizeVault.sol#L111-L118)；[attack-surface.md](./attack-surface.md) §5.1 |
| **R6** | **owner 公平性中心化**：`PrizePool.setDrawManager` 可更换开奖者，新 drawManager 可调 `awardDraw(任意随机数)` 操纵中奖者；RngRelay owner setter 可影响 VRF 可用性 | 公平性（非资金安全） | 当前 drawManager = RngRelay，随机数来自 VRF；但 owner 可随时换掉。M0 接受单 owner；M1 应评估 timelock / 多签 / 固化 drawManager | **中** | [attack-surface.md](./attack-surface.md) §6（详述）；[PrizePool.sol#L183](../../contracts/src/PrizePool/PrizePool.sol#L183) |
| **R7** | 全仓未用 `ReentrancyGuard`，依赖 CEI + immutable 信任前提 | 资金安全 | 逐函数核实 CEI 成立（见 [attack-surface.md](./attack-surface.md) §5.1 表）；关键路径 `_withdraw`/`claimPrize` 均先记账后转账 | **低**（已核实） | 需审计员确认无遗漏路径 |
| **R8** | RngRelay 硬编码 `nativePayment: true`（用 ETH 付 VRF 费用），仅支持 Base 等支持 native VRF 的链 | 部署限制 | M0 仅目标 Base；若未来需 LINK 支付需加 setter 切换 | **低**（M0 范围内） | [RngRelay.sol#L62](../../contracts/src/RngRelay/RngRelay.sol#L62) |
| **R9** | keeper 无退避 / 无 Gas bump / 无重复确认：VRF 失败时仅告警重试（无退避），极端行情可能漏开奖或清算失败 | 可用性 | ✅ **已缓解（V6 testnet soak 通过，2026-12-15）**：DrawFailed 指数退避 + gas bump 同 nonce 提费重发（含 nonce 竞争窗口守卫）+ Base 主网 8453 链注册；清算与开奖均 permissionless，第三方可补位；开奖失败不丢资金（`_reserve` 累计） | **低**（已缓解） | [keeper/src/gas.ts](../../keeper/src/gas.ts)、[keeper/src/draw.ts](../../keeper/src/draw.ts)；runbook [keeper-soak-checklist.md](../testing/keeper-soak-checklist.md) |
| **R10** | 单资产（USDC）+ 单一 vault + 单一奖币（M0 范围），无多资产分散 | 产品/集中度 | PRD §4 明确 M0 单资产；收益源可分散但 M0 单 vault | 低（设计内） | ADR-0004；M2 才扩展 |
| **R11** | 测试网奖币可为 `MockERC20`（可公开 mint），主网若误用会导致奖币无成本 → 奖池被无限注入稀释真实价值 | 部署安全 | 部署脚本在非本地链未设 `PRIZE_TOKEN_ADDRESS` 时打印 WARN；本金路径（USDC）不允许 mock，缺配置直接 revert | **低**（运维注意） | [Deploy.s.sol#L142-L152](../../contracts/script/Deploy.s.sol#L142-L152)；主网必须显式配置真实奖币 |
| **R12** | 无 Claimer / 自动派奖（M2 范围），中奖者需自行 gas 领取；未领奖金滞留 `_reserve` | 产品（非安全） | 奖金永久可领（`_claimed` 只防重复，不过期），不丢失；滞留奖金累入后续 draw 的 `drawAmount` 重新分配 | 低（设计内） | [scope.md](./scope.md) out-of-scope `Claimer/`；M2 |

## 已关闭 / 已缓解的历史问题

| 问题 | 状态 | 证据 |
|------|------|------|
| 不变量 3（TWAB 只读追溯）无自动化 fuzz | ✅ 已修复 | [InvariantsHandler.t.sol](../../contracts/test/InvariantsHandler.t.sol) handler 状态机 fuzz，256 runs × 2 实现 |
| 随机数由白名单 keeper 注入（可预测） | ✅ 已修复（v0.4.1） | RngRelay 接入 Chainlink VRF v2.5；ADR-0003 已废弃；[PrizePool.sol L12 注释](file:///Users/mac/work/2026/web3/prize-savings/contracts/src/PrizePool/PrizePool.sol#L12) 与 [contracts.md L128](file:///Users/mac/work/2026/web3/prize-savings/docs/architecture/contracts.md#L128) 漂移已修正 |
| 清算定价未归一化 token decimals | ✅ 已修复（v0.2.5.1） | [LiquidationPair.sol#L87-L88](../../contracts/src/LiquidationPair/LiquidationPair.sol#L87-L88) `computeExactAmountIn` 按 decimals 归一 |
| M0「测试网运行」无落地证据 | ✅ 已修复 | Base Sepolia 真实部署 + 真实 VRF 回调开奖通过（[project-status.md](../project-status.md) §2.2） |

## 不在本次范围、需 M1/M2/M3 解决的事项

- 形式化验证（Certora）、gas 优化审计、经济/MEV 建模：未做（见 [test-coverage.md](./test-coverage.md)）。
- 主网真实广播部署：仅完成零资金 fork dry-run（[manual-e2e-v2.1.md](../testing/manual-e2e-v2.1.md) §7.1）。
- 多资产 / 多 vault / Claimer / 自动派奖（M2）、无许可 vault factory / PFDA（M3）：见 PRD §11。
