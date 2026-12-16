# 部署拓扑

> 三个目标环境：**本地 anvil**（默认）、**Base Sepolia 测试网**（84532）与 **Base 主网**（8453，M1 上线，见下文 [Base 主网部署步骤](#base-主网部署步骤runbook)）。

## 链配置

| 网络 | chainId | RPC 端点 | 用途 |
|------|---------|----------|------|
| anvil（foundry 本地链） | 31337 | `http://127.0.0.1:8545` | 合约开发、前端联调（默认） |
| Base Sepolia | 84532 | `BASE_SEPOLIA_RPC_URL`（环境变量，不入库） | 测试网部署验证 |
| Base 主网 | 8453 | `BASE_RPC_URL`（环境变量，不入库） | 主网部署（`pnpm deploy:mainnet`）；亦用于 fork 测试（[ForkStataYield.t.sol](../../contracts/test/ForkStataYield.t.sol)） |

- 前端链配置：wagmi `foundry` / `baseSepolia` / `base` 三链，`NEXT_PUBLIC_CHAIN_ID` 选择默认链（31337 / 84532 / 8453，见 [chains.ts](../../frontend/src/lib/config/chains.ts)）。
- forge 端点：[foundry.toml](../../contracts/foundry.toml) 的 `[rpc_endpoints]`（`local` / `base` / `base_sepolia`，后两者从环境变量读取）。

## Deploy.s.sol 配置矩阵

部署脚本按环境变量选择底层资产与收益源；资金安全相关的缺省在非本地链一律 revert，不会静默降级：

| 优先级 | 变量 | YvType | 行为 |
|--------|------|--------|------|
| — | `USDC_ADDRESS` | — | 未设时仅 31337 允许部署 mock USDC；非本地链 revert（本金路径不允许 mock） |
| — | `PRIZE_TOKEN_ADDRESS` | — | 未设时部署 MockERC20 奖币；奖币不在本金路径，测试网允许（脚本打印提示） |
| 1 | `YIELD_VAULT_ADDRESS` | `stata` | 直接使用现成 ERC-4626（主路径：Aave 官方 StataToken）；校验 `asset()` 匹配 USDC；`totalSupply()==0` 时打印首充通胀攻击警告 |
| 2 | `AAVE_POOL` + `AAVE_ATOKEN` | `aave-adapter` | 部署自研 AaveYieldVault 适配器；构造器校验 `UNDERLYING_ASSET_ADDRESS`（配错市场在部署时即 revert）；同一 broadcast 内 seed 首充锚定汇率 |
| 3 | （无收益源配置） | `mock` | 仅 31337 允许 MockERC4626；非本地链 revert |

适配器 seed：`AAVE_ADAPTER_SEED`（默认 1_000 USDC）首充份额发死地址 `0xdEaD`，防 ERC-4626 通胀攻击；设 0 可跳过但脚本警告；部署者 USDC 余额不足时 revert（预检）。取舍依据见 [ADR-0005](../decisions/ADR-0005-yield-source-stata-first.md)。

### Aave 参考地址

来源：[bgd-labs/aave-address-book](https://github.com/bgd-labs/aave-address-book)（2026-10 核验）。外部协议地址不属本仓库 SSOT 管辖（[deployments.ts](../../packages/contracts/src/deployments.ts) 只承载本仓库合约），使用前建议与来源再核对。

Base 主网（fork 测试用）：

| 角色 | 地址 |
|------|------|
| Aave Pool | `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5` |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| USDC StataToken（Static Aave Base USDC，✅ 主网 fork 预演验证） | `0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc` |
| USDC StataToken（Wrapped Aave Base USDC，备用，未验证） | `0xC768c589647798a6EE01A91FdE98EF2ed046DBD6` |
| aUSDC | `0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB` |

> 主网对原生 USDC 存在两个 Aave ERC-4626 包装器，`asset()` 均为原生 USDC `0x8335…`，`Deploy.s.sol` 的 `asset()` 匹配校验对两者都通过。但只有 `0x4EA7…`（Static Aave Base USDC）已在主网 fork 上端到端验证（见 `docs/testing/manual-e2e-v2.1.md` §7.1）；真实主网部署前若改用 `0xC768…`，须重新验证取整行为与 buffer 量级。

Base Sepolia（测试网部署用）：

| 角色 | 地址 |
|------|------|
| Aave Pool | `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27` |
| USDC（测试币） | `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f` |
| USDC StataToken | `0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a` |
| PoolAddressesProvider | `0xE4C23309117Aa30342BFaae6c95c6478e0A4Ad00` |
| Chainlink VRF Coordinator v2.5 | `0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE` |
| VRF 30 gwei Key Hash | `0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71` |
| LINK（测试币） | `0xE4aB69C077896252FAFBD49EFD26B5D171A32410` |
| VRF Wrapper | `0x7a1BaC17Ccc5b313516C5E16fb24f7659aA5ebed` |

> ⚠️ 旧 Coordinator 地址 `0x5D292299385dDa5728b528490209481c887F517d` **已在链上失效**（2026-11 复核 `cast code` 返回空、无代码），切勿使用。当前有效地址来自 Chainlink 官方文档 [vrf/v2-5/supported-networks](https://docs.chain.link/vrf/v2-5/supported-networks) 的 Base Sepolia 行，并已链上核验（有代码、有余额）。`deploy-testnet.sh` 已内置该默认值；地址仍属外部协议、不属本仓库 SSOT，使用前建议与官方文档再核对。
>
> VRF 订阅需在 [Chainlink Subscription Manager](https://vrf.chain.link) 创建（选 **v2.5**）并注资（Base Sepolia 用**测试 ETH**，native payment），记下 `subId`；部署后需将 RngRelay 地址添加为 consumer。背景：Chainlink VRF v2（非 2.5）将于 2026-11-30 关停，本项目用 v2.5 不受影响。

Base 主网（M1 上线用，2026-12-16 链上核验）：

| 角色 | 地址 / 值 |
|------|-----------|
| 原生 USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| USDC StataToken（Static Aave Base USDC，主路径，✅ 主网 fork 预演验证） | `0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc` |
| Chainlink VRF Coordinator v2.5 | `0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634`（`cast code` 有代码） |
| VRF 2 gwei Key Hash | `0x00b81b5a830cb0a4009fbd8904de511e28631e62ce5ad231373d3cdad373ccab`（`s_provingKeys` 注册，lane maxGasPrice=2 gwei） |
| VRF 30 gwei Key Hash | `0xdc2f87677b01473c763cb0aee938ed3341512f6057324a584e5944e786144d70`（`s_provingKeys` 注册，lane maxGasPrice=30 gwei） |
| LINK（ERC-677，仅 LINK 付费参考；本项目用 ETH native payment） | `0x88Fb150BDc53A65fe94Dea0c9BA0a6dAf8C6e196` |

> ⚠️ **key hash 必须用链上活跃 lane（H1）**：Coordinator 的 `s_provingKeyHashes(uint256)` 当前仅注册上述 2 gwei / 30 gwei 两个 lane（无 150 gwei）。无效或已下线的 key hash 不会在 `requestDraw` 时被链上拒绝，但 oracle 永不 fulfill，表现为 `pendingRequestId` 长期非零、开奖停摆（R3）。`deploy-mainnet.sh` 已内置 `s_provingKeys(bytes32)` 注册校验门禁；手工核验：
> ```bash
> cast call 0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634 \
>   "s_provingKeys(bytes32)(bool,uint64)" $VRF_KEY_HASH --rpc-url $BASE_RPC_URL
> # 第一行须为 true；并与官方文档 https://docs.chain.link/vrf/v2-5/supported-networks 的 Base Mainnet 段再核对。
> ```
> 外部协议地址不属本仓库 SSOT，广播前须按上式重新核验。

## 本地部署步骤

推荐一条命令完成「部署 + 回填前端地址」（[scripts/deploy-local.sh](../../scripts/deploy-local.sh)）：

```bash
# 终端 1：起链（含 Multicall3 注入），保持常驻
pnpm chain

# 终端 2：部署并自动把 8 个地址写入 frontend/.env.local（保留已填的 WalletConnect projectId）
pnpm deploy:local
```

脚本内部等价于执行下列手工步骤；需要自定义时可直接照做：

```bash
# 编译 + 部署（--broadcast 实际发交易）
DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 \
TWAB_MODE=simple \
  forge script script/Deploy.s.sol --root contracts --rpc-url local --broadcast
```

部署脚本 [Deploy.s.sol](../../contracts/script/Deploy.s.sol) 依次部署 USDC、奖币、收益源（本地默认 `MockERC4626`）、TWAB（按 `TWAB_MODE` 二选一）、PrizePool、VRFCoordinatorV2_5Mock（本地）、RngRelay、PrizeVault、LiquidationPair，完成 `setDrawManager(rngRelay)` / `setVault` / `setLiquidationPair` 组装，并把 8 个地址 + `ChainId` / `YvType` 打印到 stdout（零配置行为与 SSOT 地址见 `DEPLOYMENTS[31337]`；anvil 重启后地址不变的前提是部署者 nonce 序列未被打乱）。

**本地 VRF 订阅设置**：`Deploy.s.sol` 本地分支仅部署 VRF mock 与 RngRelay（RngRelay 的 `subId` 占位为 0）。`createSubscription()` 的返回值依赖 `blockhash`，forge script 在 broadcast 阶段无法可靠捕获，因此订阅创建/注资/addConsumer 由 `deploy-local.sh` 在部署后用 `cast` 完成，并把真实 `subId` 写入 `RngRelay.setSubId`。手工部署时需补做：

```bash
# 1) 创建订阅，从 SubscriptionCreated 事件取 subId
SUB_ID=$(cast send --rpc-url $RPC --private-key $PK0 --json $VRF "createSubscription()(uint256)" \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['logs'][0]['topics'][1])")
# 2) 注资 10 ETH
cast send --rpc-url $RPC --private-key $PK0 --value 10ether $VRF "fundSubscriptionWithNative(uint256)" $SUB_ID
# 3) 添加 RngRelay 为 consumer
cast send --rpc-url $RPC --private-key $PK0 $VRF "addConsumer(uint256,address)" $SUB_ID $RNG_RELAY
# 4) 写入 RngRelay
cast send --rpc-url $RPC --private-key $PK0 $RNG_RELAY "setSubId(uint256)" $SUB_ID
```

## Base Sepolia 部署步骤（runbook）

用 [scripts/deploy-testnet.sh](../../scripts/deploy-testnet.sh)（`pnpm deploy:testnet`），脚本做 RPC 预检、配置完整性检查、`forge script --broadcast`、地址提取：

```bash
# （可选）首笔 draw 立即可开奖：把 periodOffset 设为过去 ~1 天。
# 不设则首笔开奖在部署后 ~24h（nextDrawStart）。主网/本地请勿设置。
export DRAW_PERIOD_OFFSET=$(( $(date +%s) - 86400 + 5 ))

BASE_SEPOLIA_RPC_URL=<RPC> \
DEPLOYER_PRIVATE_KEY=0x<部署账户私钥> \
USDC_ADDRESS=0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f \
YIELD_VAULT_ADDRESS=0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a \
VRF_COORDINATOR=0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE \
VRF_KEY_HASH=0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71 \
VRF_SUB_ID=<VRF subscription id> \
  pnpm deploy:testnet
```

> `VRF_COORDINATOR` 与 `VRF_KEY_HASH` 已在 `deploy-testnet.sh` 内置上表默认值，可省略不写；显式写出仅为自文档化。`VRF_SUB_ID` 为用户专属、**必填**。
>
> **广播前先 dry-run**（强烈建议，零成本排错）：把 `pnpm deploy:testnet` 换成直接跑 `forge script` **不带 `--broadcast`**，模拟成功（不 revert）再实际广播：
> ```bash
> BASE_SEPOLIA_RPC_URL=<RPC> DEPLOYER_PRIVATE_KEY=0x<部署账户私钥> \
> USDC_ADDRESS=0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f \
> YIELD_VAULT_ADDRESS=0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a \
> VRF_COORDINATOR=0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE \
> VRF_KEY_HASH=0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71 \
> VRF_SUB_ID=<id> DRAW_PERIOD_OFFSET=$(( $(date +%s) - 86400 + 5 )) \
>   forge script contracts/script/Deploy.s.sol --root contracts --rpc-url <RPC>
> ```

前置条件：

1. 部署账户持有 Base Sepolia 测试 ETH（gas）+ 测试 USDC（≥ `PRIZE_VAULT_BUFFER` 默认 5 USDC 用于播种 rounding buffer，另备冒烟用）。USDC 水龙头：[faucet.circle.com](https://faucet.circle.com) 或 [faucets.chain.link/circle](https://faucets.chain.link/circle)；仅 ETH 无 USDC 会导致部署 revert `DeployVaultBufferInsufficient` 且无法冒烟。
2. 收益源用上表 StataToken（主路径，输出 `YvType: stata`）；若 stata 份额为 0，按脚本警告先对其 seed 存款（份额发死地址）再开放 PrizeVault 存款。
3. `PRIZE_TOKEN_ADDRESS` 可省略（部署 MockERC20 奖币，liquidator 需自行 mint）。
4. **VRF 订阅**：在 [Chainlink Subscription Manager](https://vrf.chain.link) 创建订阅（选 **v2.5**）→ 选 Base Sepolia → 注资测试 ETH（native payment，建议 ≥0.1 ETH）→ 确认状态 Active，记下 `subId` 填入 `VRF_SUB_ID`。`VRF_KEY_HASH` 用上表 30 gwei 值，`VRF_COORDINATOR` 用上表地址。

部署后必做：

1. **地址已自动回填**：`deploy-testnet.sh` 会把 8 个地址 + `NEXT_PUBLIC_CHAIN_ID=84532` 写入 `frontend/.env.local`（保留 WalletConnect projectId）。`getDeployment()` 对未在 `DEPLOYMENTS` 登记的链（如 84532）完全由 `NEXT_PUBLIC_*` env 解析，无需改源码。
2. **VRF consumer 注册**：在 Chainlink Subscription Manager 中将部署得到的 RngRelay 地址添加为订阅 consumer（或由订阅 owner 调 `addConsumer(subId, rngRelay)`）。未添加则 `requestDraw` 会 revert `InvalidConsumer`。
3. **生产 SSOT（可选）**：若要把真实 Base Sepolia 地址固化为团队共享的 SSOT，可把 8 个地址补入 [deployments.ts](../../packages/contracts/src/deployments.ts) 的 `DEPLOYMENTS[84532]` 并同 PR 提交。此时 env 仍可覆盖（优先级更高），便于本地 fork 测试用不同地址。**禁止预填占位假地址**。
4. **前端切换**：确认 `frontend/.env.local` 中 `NEXT_PUBLIC_CHAIN_ID=84532` 且 8 个地址非空，`pnpm frontend:build` 验证。
5. **接线校验**：`cast call $PRIZE_POOL "drawManager()(address)"` 应等于 RngRelay；`cast call $RNG_RELAY "subId()(uint256)"` 应等于配置的 `VRF_SUB_ID`；`cast call $RNG_RELAY "pendingRequestId()(uint256)"` 应为 0。
6. **rounding buffer 已由部署脚本自动播种（先于任何用户存款）**：`PrizeVault` 把 `convertToShares/Assets` 设为恒等映射（本金 1:1），而真实 StataToken 存/取款各向下取整约 1 单位 → 首笔存款后 `totalAssets() < totalSupply()`，全额 `redeem` 会 revert `ERC20: transfer amount exceeds balance`。`Deploy.s.sol` 在非 mock 收益源（stata / aave-adapter）部署末尾，自动由部署者向 `PrizeVault` **直接转账** `PRIZE_VAULT_BUFFER`（默认 5 USDC，普通 `transfer`，不调 `deposit`、不 mint 份额）做实 buffer；部署者 USDC 余额不足会 revert `DeployVaultBufferInsufficient`。mock 本地路径无舍入，跳过。设 `PRIZE_VAULT_BUFFER=0` 可跳过自动播种（需手动补），后续 buffer 耗尽时也可手动 top-up：
   ```bash
   cast send --rpc-url $RPC --private-key $DEPLOYER $USDC "transfer(address,uint256)" $PRIZE_VAULT 5000000   # 5 USDC
   ```
   校验 `totalAssets() >= totalSupply()` 成立。5 USDC ≈ 5e6 单位可吸收约百万级存取的取整尘，后续收益入账会持续增厚 buffer。已在 Base Sepolia fork 验证（2 USDC 解开被卡住的 100 USDC 全额赎回）；Base 主网 fork 同样复现（主网 StataToken 存/取共向下取整 2 单位，存 100 USDC 后 `totalAssets=99,999,998`，2 USDC buffer 后全额赎回成功）。CI 复现：[`contracts/test/RoundingInvariants.t.sol`](../../contracts/test/RoundingInvariants.t.sol) 用会舍入的 `RoundingMockERC4626` 覆盖该不变量。根因与测试覆盖缺口见 `docs/testing/manual-e2e-v2.1.md` §8 FAQ。
7. **冒烟**：对 PrizeVault 小额 `deposit` → `redeem` roundtrip（**先完成步骤 6 的 buffer 播种**）；`cast call` 验证 `PrizeVault.totalAssets() >= totalSupply()`（零损失）与 `TwabController.totalSupply() == PrizeVault.totalSupply()`（份额守恒）。
8. **开奖冒烟**：
   - **keeper 自动化**：P2-2 起 `requestDraw` 与 VRF 回调监控由 keeper 自动完成（`pnpm keeper:start`）；本节手工命令仅用于调试边界或 keeper 离线兜底。
   - 若部署时设了 `DRAW_PERIOD_OFFSET`（过去时间），部署后 `nextDrawStart() <= now`，立即可请求；否则需等到 `cast call $PRIZE_POOL "nextDrawStart()(uint32)"` 对应的时间戳（默认部署后 ~24h，真实链无法 warp）。
   - `cast send $RNG_RELAY "requestDraw()"`，**`pendingRequestId` 非零期间勿重复请求**（会 revert `RngRelayRequestInFlight`）。
   - 等待 VRF 回调（Base Sepolia 约 1-2 分钟：3 确认 + Chainlink 处理）。轮询 `cast call $RNG_RELAY "pendingRequestId()(uint256)"` 归零即回调完成。
   - **用 `cast tx <回调交易hash>` 看 receipt 验证事件**（避免公共 RPC `eth_getLogs` 区块范围限制）：回调交易应含 RngRelay 的 `DrawFulfilled(requestId, drawId, randomNumber)` 与 PrizePool 的 `DrawAwarded(drawId, ...)`。`drawId` 从 0 递增到 1 即开奖成功。
   - 注意：设了 offset 时首笔 draw 的 TWAB 窗口在过去，若无部署前存款则 `totalTwab` 为 0、无中奖者——此步只验证**开奖机制**，中奖/领奖留待下一自然 draw。
   - **回调失败回退**：若 `pendingRequestId` 长时间不归零（回调丢失或 Out of Gas），owner 可调 `setCallbackGasLimit(uint32)` 提高 gas（如 1_000_000）→ `resetPendingRequest()` 清零在途 → 重新 `requestDraw()`。

## Base 主网部署步骤（runbook）

> 主网广播**不可逆且涉及真实用户资金**。本节是给运营者的人工执行手册；仓库脚本只做前置门禁与地址回填，**不会替代人工确认**。对应规划见 `.trae/documents/P3-3-mainnet-launch_plan.md`。

### 0. 硬前置（广播前逐项确认）

1. **审计（D1）**：第三方审计已完成且高危问题已闭环；确认审计范围覆盖当前 `contracts/script/Deploy.s.sol`（部署脚本）。未通过则只做仓库准备，不广播。
2. **奖币决策（D2，一经部署不可更改）**：`PrizePool.prizeToken` 为 `immutable`（[PrizePool.sol](../../contracts/src/PrizePool/PrizePool.sol) 构造器写入，无 setter），选错只能重新部署全套合约。M1 推荐**原生 USDC** `0x8335…`：清算 tokenIn/tokenOut 同币，与「固定 1:1 起拍 + 24h 线性降价、无预言机」的荷兰拍自洽；keeper 付出 USDC、收回 USDC，本金可循环。其他美元稳定币（DAI 等）需先验证 `approve` 兼容性（USDT 式「非零授权必须先归零」会让现有 keeper 直接覆盖式 approve revert，需改 keeper）；WETH 等波动币因名义 1:1 起拍价会使清算挤在每期末尾、可能无法成交，M1 不适用。
3. **VRF key hash 活跃档位（H1）**：用上文 `s_provingKeys` 调用确认所选 hash 第一行返回 `true`（当前可选 2 gwei / 30 gwei）。
4. **收益预期（H2）**：查 StataToken 当前 APY（`0x4EA7…`），确认主网「有奖可抽」；收益近零时评估备用收益源或延迟上线。
5. **清算本金（H3）**：主网 keeper 清算用的是**真实 USDC**（非测试网可 mint 的 MockERC20），需向 keeper 地址预充并持续补足 USDC，否则清算空转、收益滞留无法注入奖池。
6. **subgraph 成本（H4）**：Base 主网 subgraph 需部署到 The Graph 去中心化网络（通常需质押 GRT），提前确认成本与 curator。
7. **部署账户资金**：Base ETH（gas）+ 原生 USDC ≥ `PRIZE_VAULT_BUFFER`（默认 5 USDC，播种 rounding buffer）；若走 Aave 适配器回退路径另需 `AAVE_ADAPTER_SEED`（默认 1000 USDC）。
8. **VRF 订阅**：[vrf.chain.link](https://vrf.chain.link) 创建 **v2.5** 订阅 → 选 Base 主网 → 以 ETH 注资（native payment，建议 ≥0.1 ETH）→ 记录 `subId`。
9. **StataToken 份额**：`cast call 0x4EA7… "totalSupply()(uint256)" --rpc-url $BASE_RPC_URL` 应 > 0（主网 fork 已验证；为 0 时存在首充通胀窗口，须先 seed）。

### 1. dry-run（零成本模拟，必做）

`scripts/deploy-mainnet.sh` 会强制校验：RPC chainId==8453、必填 env、`VRF_COORDINATOR`/奖币/USDC/收益源 `cast code` 非空、`VRF_KEY_HASH` 已在 Coordinator 注册、禁止 `DRAW_PERIOD_OFFSET`。`DRY_RUN=1` 时 forge 不带 `--broadcast`，不写 `.env.local`：

```bash
BASE_RPC_URL=https://mainnet.base.org \
DEPLOYER_PRIVATE_KEY=0x<部署账户私钥> \
VRF_SUB_ID=<主网订阅 id> \
VRF_COORDINATOR=0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634 \
VRF_KEY_HASH=0x00b81b5a830cb0a4009fbd8904de511e28631e62ce5ad231373d3cdad373ccab \
PRIZE_TOKEN_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
DRY_RUN=1 pnpm deploy:mainnet
```

`USDC_ADDRESS`（`0x8335…`）与 `YIELD_VAULT_ADDRESS`（`0x4EA7…`）脚本已内置主网默认值，可省略；显式写出仅为自文档化。模拟须无 revert，失败先修正配置，不进入广播。

### 2. 真实广播（人工执行）

去掉 `DRY_RUN=1` 执行同一命令。脚本广播后从输出提取 9 个地址并回填 `frontend/.env.local`（`NEXT_PUBLIC_CHAIN_ID=8453`，保留已有 WalletConnect projectId）。**记录部署区块号**（subgraph startBlock 用，取部署区块或前推少量）。

### 3. 部署后必做（顺序敏感）

1. **VRF consumer 注册**：在 vrf.chain.link 把 RngRelay 加为订阅 consumer，否则 `requestDraw` revert `InvalidConsumer`。
2. **接线校验**：
   ```bash
   cast call $PRIZE_POOL "drawManager()(address)" --rpc-url $BASE_RPC_URL        # == RNG_RELAY
   cast call $RNG_RELAY "subId()(uint256)" --rpc-url $BASE_RPC_URL               # == VRF_SUB_ID
   cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $BASE_RPC_URL     # == 0
   cast call $PRIZE_VAULT "totalAssets()(uint256)" --rpc-url $BASE_RPC_URL       # >= totalSupply
   ```
3. **不变量冒烟（小额真实资金）**：PrizeVault 小额 `deposit` → `redeem` roundtrip；验证 `totalAssets() >= totalSupply()`（零损失，buffer 已自动播种 5 USDC）与 `TwabController.totalSupply() == PrizeVault.totalSupply()`（份额守恒）。
4. **首笔自然开奖**：主网不可 warp，首笔 draw 在部署后约 24h（`nextDrawStart()`）。keeper 自动 `requestDraw` → VRF 回调；用 `cast tx <回调 hash>` 验证 receipt 含 `DrawFulfilled` 与 `DrawAwarded`，`drawId` 0→1。首笔若窗口在存款前则 `drawAmount=0` 属预期，机制验证即可。
5. **owner 交接（D3，可选，建议上线稳定后再做）**：PrizePool/PrizeVault 用 OZ 一步交接：
   ```bash
   cast send --rpc-url $BASE_RPC_URL --private-key $DEPLOYER_PK $PRIZE_POOL  "transferOwnership(address)" $MULTISIG
   cast send --rpc-url $BASE_RPC_URL --private-key $DEPLOYER_PK $PRIZE_VAULT "transferOwnership(address)" $MULTISIG
   ```
   RngRelay 是 Chainlink `ConfirmedOwner` **两步交接**（仅 propose，新 owner 必须 accept）：
   ```bash
   cast send --rpc-url $BASE_RPC_URL --private-key $DEPLOYER_PK $RNG_RELAY "transferOwnership(address)" $MULTISIG
   cast send --rpc-url $BASE_RPC_URL --private-key $MULTISIG_PK $RNG_RELAY "acceptOwnership()"
   ```
   注意 `transferOwnership` 不可转给当前 owner 自身（会 revert）；RngRelay 交接后 `setKeyHash`/`setCallbackGasLimit`/`resetPendingRequest` 均需多签发起。

### 4. SSOT / subgraph / 前端 / keeper 收口

1. **回填 SSOT**：把 9 个真实地址写入 [deployments.ts](../../packages/contracts/src/deployments.ts) 的 `DEPLOYMENTS[8453]`（subgraphUrl 可稍后补）；把 4 个 dataSource 地址 + `startBlock` 写入 [subgraph/networks.json](../../subgraph/networks.json) 的 `8453`（network=`base`）。**禁止预填占位假地址**。
2. **主网 subgraph**：`SUBGRAPH_NETWORK=8453 pnpm subgraph:build` 重渲染 `subgraph.yaml`（CI 校验渲染产物与模板同步）→ 按 [subgraph/ARCHITECTURE.md](../../subgraph/ARCHITECTURE.md) 部署到 The Graph 去中心化网络（H4）；从 startBlock 回扫验证 `draws`/`drawRequests`/`deposits` 落库无 mapping 错误；端点回填 `DEPLOYMENTS[8453].subgraphUrl`。
3. **前端主网构建**：`NEXT_PUBLIC_CHAIN_ID=8453 pnpm frontend:build` 须通过（wagmi `base` 链已支持；`DEPLOYMENTS[8453]` 回填后 SSR 解析到真实地址），再部署托管。
4. **keeper 主网**：`keeper/.env` 配主网 `RPC_URL` 与清算钱包私钥（备 ETH + USDC，H3）→ 先 `LIQUIDATION_DRY_RUN=true pnpm keeper:start` 验证 `getDeployment(8453)` 地址解析与只读日志 → 再生产常驻（systemd/pm2）→ 观察至少一个完整开奖周期。
5. **文档收口**：更新 [project-status.md](../project-status.md)（版本/commit/P3-3/硬证据/G7）、[known-risks.md](../audit/known-risks.md)（R11 奖币把关、R6 交接状态）、[manual-e2e-v2.1.md](../testing/manual-e2e-v2.1.md) 主网执行记录。

### 5. 安全披露与 Bug Bounty

- 主网上线同步开放安全披露渠道：在仓库安全策略（GitHub Security Advisories）与本处公布披露邮箱；赏金平台（Immunefi 等）、严重等级与赏金范围由运营方确定后回填本节（D4）。
- 披露原则：负责任披露，细节在补丁与公告发布前不公开；与 [docs/audit/](../audit/README.md) 的 invariants / known-risks 保持一致的严重度口径。
- 上线初期建议保持「有限 TVL + owner 应急响应窗口」，确认至少一个完整开奖与清算周期无异常后再开放推广。

## 已部署地址（SSOT）

权威地址表在代码中：[packages/contracts/src/deployments.ts](../../packages/contracts/src/deployments.ts)。`DEPLOYMENTS[31337]` 已回填（anvil 零配置部署的确定性地址）；`DEPLOYMENTS[84532]` 已回填测试网真实部署；`DEPLOYMENTS[8453]` 待主网广播验证后按上文 runbook 回填（**禁止预填占位假地址**），未回填时前端可从 `NEXT_PUBLIC_*` env 读取地址。`pnpm deploy:local` / `pnpm deploy:testnet` / `pnpm deploy:mainnet` 均自动写入 `frontend/.env.local`（默认路径，不入库）。需要共享给团队或换种方式时也可以：

1. 把 stdout 地址写入 `DEPLOYMENTS[84532]` / `DEPLOYMENTS[8453]`（随仓库共享，作为生产 SSOT）；或
2. 依赖部署脚本自动写入的 `frontend/.env.local`（个人本地、不入库，适合本地 fork 联调）。

> 安全约束：`.env*` 不入库；`PRIVATE_KEY` 只允许存在于本地环境。

## 环境变量清单

### frontend（`NEXT_PUBLIC_` 前缀，构建期注入）

| 变量 | 必填 | 说明 |
|------|------|------|
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | 连钱包时必填 | WalletConnect Cloud projectId；占位值仅能通过构建 |
| `NEXT_PUBLIC_CHAIN_ID` | 否 | 默认 `31337`；`84532` 切到 Base Sepolia，`8453` 切到 Base 主网（wagmi `base`） |
| `NEXT_PUBLIC_RPC_URL` | 否 | 默认 `http://127.0.0.1:8545` |
| `NEXT_PUBLIC_USDC` / `NEXT_PUBLIC_PRIZE_TOKEN` / `NEXT_PUBLIC_YIELD_VAULT` / `NEXT_PUBLIC_TWAB_CONTROLLER` / `NEXT_PUBLIC_PRIZE_POOL` / `NEXT_PUBLIC_RNG_RELAY` / `NEXT_PUBLIC_VRF_COORDINATOR` / `NEXT_PUBLIC_PRIZE_VAULT` / `NEXT_PUBLIC_LIQUIDATION_PAIR` | 否 | 逐项覆盖 SSOT 地址 |

### keeper（运行期注入，[keeper/.env.example](../../keeper/.env.example)；完整 runbook 见下文「keeper 运行」）

| 变量 | 必填 | 说明 |
|------|------|------|
| `RPC_URL` | 是 | 节点 RPC（本地 `http://127.0.0.1:8545` / 测试网 Base Sepolia RPC） |
| `PRIVATE_KEY` | 是 | 清算机器人签名密钥（0x 前缀 32 字节 hex）；对应地址需持有 gas（ETH）与奖币；清算与开奖均无许可，**无需** `setDrawManager` 授权 |
| `LIQUIDATION_POLL_INTERVAL_MS` | 否 | 轮询间隔毫秒，默认 `15000` |
| `LIQUIDATION_MAX_AMOUNT_OUT` | 否 | 单次清算上限（raw tokenOut 单位，字符串）；不设 = 全额清算 |
| `LIQUIDATION_DRY_RUN` | 否 | `true` 时只读：跳过所有写交易（清算 `approve`/`swap` + 开奖 `requestDraw`），仅打印意图；首次上线 / 换链必跑 |
| `DRAW_BACKOFF_BASE_MS` | 否 | DrawFailed 退避起始延迟，默认 `60000`（1min） |
| `DRAW_BACKOFF_CAP_MS` | 否 | DrawFailed 退避上限，默认 `1800000`（30min） |
| `GAS_BUMP_MULTIPLIER` | 否 | 卡住交易的提费倍率，默认 `1.5`，必须 > 1.1（replacement 规则） |
| `GAS_BUMP_MAX_ATTEMPTS` | 否 | 最大 bump 次数，默认 `3` |
| `GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS` | 否 | 每次 attempt 等确认的超时，默认 `90000`（90s） |

### 合约脚本与测试（forge 环境变量）

| 变量 | 说明 |
|------|------|
| `DEPLOYER_PRIVATE_KEY` | 部署者私钥（本地默认 anvil 账户 #0） |
| `TWAB_MODE` | `simple`（默认）/ `observation` |
| `USDC_ADDRESS` / `PRIZE_TOKEN_ADDRESS` | 指向已部署代币；缺省时本地部署 mock（USDC 仅限 31337） |
| `YIELD_VAULT_ADDRESS` | 收益源主路径（现成 ERC-4626，如 Aave StataToken） |
| `AAVE_POOL` / `AAVE_ATOKEN` / `AAVE_ADAPTER_SEED` | 适配器回退路径（与 `YIELD_VAULT_ADDRESS` 互斥，配一半 revert；seed 默认 1_000 USDC） |
| `PRIZE_VAULT_BUFFER` | PrizeVault rounding buffer（默认 5 USDC）；非 mock 收益源部署时由部署者直接转入 PrizeVault（不 mint 份额）；设 0 跳过需手动补 |
| `BASE_RPC_URL` | Base 主网 RPC：`pnpm deploy:mainnet` 必填（脚本校验 chainId=8453）；亦用于 fork 测试，未设时 `ForkStataYield.t.sol` 自动 skip |
| `BASE_SEPOLIA_RPC_URL` | Base Sepolia RPC，`pnpm deploy:testnet` 必填 |
| `VRF_COORDINATOR` | Chainlink VRF Coordinator v2.5 地址（非本地必填；本地用内置 mock） |
| `VRF_KEY_HASH` | VRF key hash（非本地必填；本地用固定值） |
| `VRF_SUB_ID` | VRF 订阅 ID（非本地必填；本地由 deploy-local.sh 创建并注入） |
| `VRF_REQUEST_CONFIRMATIONS` | VRF 请求确认数（默认 3） |
| `VRF_CALLBACK_GAS_LIMIT` | VRF 回调 gas 上限（默认 500_000） |
| `DRAW_PERIOD_OFFSET` | 可选，uint256 秒级时间戳；非 0 时覆盖 `PrizePool.drawPeriodOffset`（默认 `block.timestamp`）。测试网设为过去时间可让首笔 draw 部署后立即可开奖；主网/本地勿设 |

## 开奖管理（部署后必做）

[Deploy.s.sol](../../contracts/script/Deploy.s.sol) 中 `PrizePool` 的初始 `drawManager` 是 **RngRelay**（`setDrawManager(rngRelay)` 在部署时自动完成）。RngRelay 作为 VRF consumer，在 `requestDraw()` 触发 VRF 回调后自动调用 `awardDraw`，无需 keeper 注入随机数。

- 本地：`deploy-local.sh` 自动完成 VRF mock 订阅创建/注资/addConsumer/setSubId，开箱即用。
- 测试网：需在 Chainlink Subscription Manager 中将 RngRelay 设为订阅 consumer（见上节）。
- owner 权限：RngRelay 继承 `VRFConsumerBaseV2Plus` 的 `onlyOwner`，可调整 `setSubId` / `setKeyHash` / `setRequestConfirmations` / `setCallbackGasLimit`，以及安全阀门 `resetPendingRequest`（仅当 VRF 回调永久丢失时使用）。

## keeper 运行（runbook）

keeper 是常驻 Node 进程，运行时走 [tsx](https://github.com/privatenumber/tsx)（SDK `main` 指向 TS 源码、`node` 无法直接加载 `.ts`；CI 的 `pnpm keeper:build` 是 `tsc --noEmit` 纯类型门，不产出运行时产物）。**P2-1 收益清算循环 + P2-2 到期开奖循环均已实现**：draw 到期自动调无许可的 `requestDraw` 并监控 VRF 回调（见下）；手工 `cast` 仅用于调试或 keeper 离线兜底（见上节「开奖冒烟」）。模块细节见 [keeper/ARCHITECTURE.md](../../keeper/ARCHITECTURE.md)。

开奖流程为 `RngRelay.requestDraw()` → VRF 回调 → `PrizePool.awardDraw()`，keeper 只需在 draw 到期时调用无许可的 `requestDraw`（[ADR-0003](../decisions/ADR-0003-keeper-injected-rng-over-pfda.md) 已废弃），不生成也不注入随机数。

### 前置条件

1. 已按上节完成目标链部署（本地 `pnpm deploy:local`、测试网 `pnpm deploy:testnet` 或主网 `pnpm deploy:mainnet`），地址已在 SSOT 可解析——keeper 用 `getDeployment(chainId)`（**不读** `NEXT_PUBLIC_*`），依赖 `DEPLOYMENTS` 已登记的链：31337 / 84532 / 8453（主网地址在广播并回填 `DEPLOYMENTS[8453]` 后才可被 keeper 解析）。
2. keeper 钱包（`PRIVATE_KEY` 对应地址）持有：
   - **gas**：目标链原生代币（本地 anvil 账户 #0 自带 10000 ETH；测试网需 Base Sepolia 测试 ETH；主网需真实 ETH）。
   - **奖币（清算本金）**：清算需用奖币出价。本地与测试网奖币均为无权限 `MockERC20`，任意地址可 mint：
     ```bash
     cast send $PRIZE_TOKEN "mint(address,uint256)" $KEEPER_ADDRESS <amount> --rpc-url $RPC
     ```
     主网奖币为真实资产（M1 推荐原生 USDC），**无法 mint**：运营方需向 keeper 地址预充并持续补足 USDC 清算本金（见主网 runbook H3），否则日志每 tick 提示奖币余额不足并跳过清算。

### 启动

```bash
# 1. 安装依赖（workspace 软链 @prize-savings/contracts）
pnpm install

# 2. 配置环境变量
cp keeper/.env.example keeper/.env
# 编辑 keeper/.env：填 RPC_URL、PRIVATE_KEY；首次建议 LIQUIDATION_DRY_RUN=true

# 3. 类型检查（CI gate，本地也建议先过）
pnpm keeper:build

# 4. 先干跑验证启动 + 只读读链（不发任何交易）
LIQUIDATION_DRY_RUN=true pnpm keeper:start
# 观察启动日志：[keeper] boot chainId=… keeper=… prizePool=… liquidationPair=… dryRun=true
# 无报错即 Ctrl-C 停止（SIGINT 会等待在途 tick 最长 3s 后干净退出）

# 5. 生产运行（清算会真实发 approve + swap 交易）
pnpm keeper:start
# 开发热重载：pnpm keeper:dev
```

> 启动日志**不打印私钥**。dry-run 下每 tick 打印 `[liquidation][dry-run] available=… amountOut=… amountIn=… prizeBalance=… allowance=… sufficient=…`；非 dry-run 下无可清算收益时静默，奖币余额不足时每 tick `[liquidation] prize token balance … < required amountIn …; skipping` warn（提示充值），成功清算打印 `[liquidation] OK tx=… actualAmountIn=… actualAmountOut=…`。

### 本地 anvil 快速联调（造收益 + 观察清算）

```bash
# 终端 1：起链（保持常驻）
pnpm chain

# 终端 2：部署（确定性地址写入 frontend/.env.local，见 getDeployment(31337)）
pnpm deploy:local

# 终端 2：给 keeper 钱包造收益 + 充奖币
# （keeper = anvil 账户 #0 = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266）
RPC=http://127.0.0.1:8545
PK0=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
KEEPER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
USDC=0x5FbDB2315678afecb367f032d93F642f64180aa3
YIELD=0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0
VAULT=0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6
PRIZE=0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512
PAIR=0x8A791620dd6260079BF849Dc5567aDC3F2FdC318
cast send $USDC  "mint(address,uint256)" $KEEPER 2000000000 --rpc-url $RPC --private-key $PK0 >/dev/null
cast send $USDC  "approve(address,uint256)" $VAULT 1000000000 --rpc-url $RPC --private-key $PK0 >/dev/null
cast send $VAULT "deposit(uint256,address)" 1000000000 $KEEPER --rpc-url $RPC --private-key $PK0 >/dev/null
cast send $USDC  "mint(address,uint256)" $YIELD 100000000 --rpc-url $RPC --private-key $PK0 >/dev/null   # 捐赠 100 USDC 收益
cast send $PRIZE "mint(address,uint256)" $KEEPER 1000000000000000000000000 --rpc-url $RPC --private-key $PK0 >/dev/null
cast call $PAIR "liquidatableBalanceOf()(uint256)" --rpc-url $RPC   # 应 > 0

# 终端 3：跑 keeper，观察 approve + swap 成功
RPC_URL=$RPC PRIVATE_KEY=$PK0 LIQUIDATION_POLL_INTERVAL_MS=5000 pnpm keeper:start
```

> 上述地址是 `DEPLOYMENTS[31337]` 的确定性地址（部署者 nonce 序列未被打乱时不变，见上节「本地部署步骤」）；如需重新取值，看 `pnpm deploy:local` 的 stdout 或 [packages/contracts/src/deployments.ts](../../packages/contracts/src/deployments.ts) 中 `DEPLOYMENTS[31337]`。

### 进程管理 / 上线形态

M0 无 Dockerfile，以常驻进程方式运行（任选其一）：

- **systemd**（推荐 Linux VPS）：`ExecStart=/usr/bin/env pnpm --filter @prize-savings/keeper start`，`WorkingDirectory` 指向仓库根，`Restart=always`，从 `keeper/.env` 加载环境变量。
- **pm2**：`pm2 start "pnpm --filter @prize-savings/keeper start" --name prize-keeper`。
- **容器化（P2 / M1 可选）**：补多阶段 `Dockerfile`（`node:20-alpine` + `pnpm install --frozen-lockfile --prod`，`CMD ["pnpm","--filter","@prize-savings/keeper","start"]`）；当前未提供。

日志走 stdout，由进程管理器 / 容器采集。告警建议：奖币余额持续不足（每 tick warn）、连续 tick 报错、mempool 卡死交易——M0 人工盯日志，M1 再接监控。

### 已知限制（M0）

- 单实例 + 串行：单 keeper 进程；draw 与清算同 tick 串行（draw 在前）。多实例重复请求会 revert `RngRelayRequestInFlight`（被捕获，不双重开奖）。
- ✅ **DrawFailed 退避（已实现，V6 soak 已验证）**：回调中 `awardDraw` revert → `nextDrawStart` 未推进 → 指数退避（默认 60s 起、30min 封顶），冷却期不重发；观察到任何 draw 推进即清零。见 [keeper/ARCHITECTURE.md](../../keeper/ARCHITECTURE.md)「退避与 gas bump」。
- ✅ **gas bump（已实现，V6 soak 已验证）**：mempool 卡死的交易用同一 nonce 提费重发（默认 1.5×、≥110% 单调、最多 3 次），含 nonce 竞争窗口守卫，不再超时换新 nonce 重发。见 [keeper/src/gas.ts](../../keeper/src/gas.ts)。
- 无单元测试框架：清算链上语义由 `contracts/test/LiquidationPair.t.sol` 覆盖；keeper 侧靠 `tsc` 类型门 + anvil 运行时冒烟 + testnet soak（见 [keeper-soak-checklist.md](../testing/keeper-soak-checklist.md)）。
