# P3-3 主网上线实施计划

> 目标：把 M0 无损储蓄抽奖从测试网（Base Sepolia 84532）推进到 **Base 主网（8453）真实上线**，覆盖 PRD §11「M1 上线：部署主网（单链单资产）+ bug bounty」。
>
> **重要边界**：主网广播不可逆、涉及真实用户资金。本计划分两阶段——
> - **阶段一（仓库上线准备，agent 执行，无任何真实链上广播）**：补齐脚本、前端链支持、文档 runbook、主网安全把关。这些改动让仓库"具备上线能力"，零资金风险。
> - **阶段二（上线执行 runbook，用户用自己的部署密钥/RPC 执行）**：预检 → dry-run（零成本模拟）→ 广播 → 后验 → 回填 SSOT → subgraph 主网 → keeper 主网 → bug bounty。**agent 不代发任何主网交易**，只在 dry-run（只读模拟）与后验读链环节提供协助。

---

## 1. 仓库调研结论

### 1.1 已就绪的前置条件（核实）

| 项 | 状态 | 证据 |
|----|------|------|
| M0 闭环 + P0–P2 | ✅ 完成 | [project-status.md](../docs/project-status.md) §2；合约 61 passed / 0 failed / 1 skipped；Base Sepolia 真实部署 + 真实 VRF 回调开奖通过 |
| P3-1 审计准备包 | ✅ 就绪 | [docs/audit/](../docs/audit/) 五篇（scope/invariants/attack-surface/known-risks/test-coverage）|
| P3-2 主网 fork 零资金 dry-run | ✅ 通过（2026-11-30）| [manual-e2e-v2.1.md §7.1](../docs/testing/manual-e2e-v2.1.md)：配置自洽（StataToken.asset()==原生 USDC）、取整 bug 主网复现 delta=2、buffer 修复有效、开奖机制 `DrawFulfilled`+`DrawAwarded` 随机数一致 |
| keeper 主网硬化（R9） | ✅ 已缓解 | V6 testnet soak 通过（2026-12-15）：DrawFailed 指数退避 + gas bump 同 nonce 提费重发；[clients.ts](../keeper/src/clients.ts) 已注册 `base`（8453）EIP-1559 费率 |
| `Deploy.s.sol` 非本地链通用支持 | ✅ | `isLocal = block.chainid == 31337`；8453 与 84532 走同一非本地分支（强制真实 USDC/收益源/VRF，缺配置 revert）|
| `foundry.toml` 主网 RPC | ✅ | `base = "${BASE_RPC_URL}"` 端点已存在，仅 fork 测试用，现可复用于部署 |

### 1.2 当前仓库对主网（8453）的支撑缺口（本计划要补）

1. **无主网部署脚本**：只有 [scripts/deploy-local.sh](../scripts/deploy-local.sh) 与 [deploy-testnet.sh](../scripts/deploy-testnet.sh)（后者硬编码 84532）。8453 需手工拼 forge 命令，易错（VRF 陈旧地址事故即源于此）。
2. **前端不支持主网链**：[chains.ts](../frontend/src/lib/config/chains.ts) 只导入 `baseSepolia`/`foundry`，`NEXT_PUBLIC_CHAIN_ID=8453` 会错误落到 foundry 分支。
3. **主网奖币无把关（R11）**：`Deploy.s.sol` 在非本地链未设 `PRIZE_TOKEN_ADDRESS` 时只 WARN 并部署 `MockERC20`（可公开 mint）；测试网联调依赖此行为（84532 的 prizeToken 就是 MockERC20），但**主网绝不能用**。需在主网部署脚本层强制必填（不改合约，保持测试网与审计范围稳定）。
4. **无主网 runbook**：[deployment.md](../docs/architecture/deployment.md) 开头仍写「Base 主网仅用于 fork 测试，尚无主网部署规划」；Aave 地址表有主网 USDC/Stata，但**无主网 VRF v2.5 配置**。
5. **SSOT 未登记主网**（预期，部署后回填）：[deployments.ts](../packages/contracts/src/deployments.ts) 无 `DEPLOYMENTS[8453]`、[subgraph/networks.json](../subgraph/networks.json) 无 8453。**禁止预填假地址**（项目规则），部署后回填。
6. **无安全披露 / bug bounty 落点**（PRD §10.1）。
7. **owner 交接（R6）需按正确机制执行**：三个合约 owner 机制各不相同——PrizePool 由 `Ownable(msg.sender)` 固定为 deployer（[构造器 L53-L66](../../contracts/src/PrizePool/PrizePool.sol#L53-L66)，末尾参数是 `drawManager_` 不是 owner）；PrizeVault 构造器末尾 `owner_` 是 owner（[L35-L42](../../contracts/src/PrizeVault/PrizeVault.sol#L35-L42)）；RngRelay 继承 `VRFConsumerBaseV2Plus → ConfirmedOwner(msg.sender)`（[RngRelay.sol L33-L46](../../contracts/src/RngRelay/RngRelay.sol#L33-L46)），其 `transferOwnership` 是**两步交接**（propose → 新 owner `acceptOwnership`）。主网转多签/timelock 统一走**部署后手工交接**（runbook Step 10.5），本计划**不改 `Deploy.s.sol`**，避免为首次主网部署引入三种 owner 机制的脚本复杂度。

### 1.3 已核实的主网外部参数（2026-12-16 取官方源，广播前须重验）

来源：[Chainlink VRF v2.5 Supported Networks](https://docs.chain.link/vrf/v2-5/supported-networks)（官方文档）+ [manual-e2e-v2.1.md §7.1](../docs/testing/manual-e2e-v2.1.md) 主网 fork 已验证。

| 角色 | 地址 | 备注 |
|------|------|------|
| 原生 USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 主网 fork 已验证 `StataToken.asset()==此地址` |
| USDC StataToken（Static Aave Base USDC，主路径）| `0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc` | 主网 fork 已验证；`totalSupply > 0`（无通胀攻击窗口）|
| VRF Coordinator v2.5（Base 主网）| `0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634` | **官方文档取值，广播前必须 `cast code` 核验有代码**（测试网曾踩陈旧地址坑）|
| VRF 2 gwei Key Hash（Base 主网）| `0x00b81b5a830cb0a4009fbd8904de511e28631e62ce5ad231373d3cdad373ccab` | 官方文档取值；官方另有 30 / 150 gwei 档。**广播前必须核实当前活跃档位**（见 §1.5 硬前置 H1）|
| LINK（Base 主网）| `0x88Fb150BDc53A65fe94Dea0c9BA0a6dAf8C6e196` | native 支付用 ETH，LINK 仅参考 |

> ⚠️ VRF 地址属于外部协议、不属本仓库 SSOT。鉴于 84532 曾发生 Coordinator 陈旧地址（`0x5D29…` 链上无代码）事故，`deploy-mainnet.sh` 会对 `VRF_COORDINATOR` 做 `cast code` 预检：无代码直接 exit 1。runbook 强制与官方文档二次核对。

### 1.4 上线前必须由用户确认的决策（影响阶段二执行，不阻塞阶段一仓库准备）

| # | 决策 | 推荐 | 说明 |
|---|------|------|------|
| D1 | **第三方审计是否已完成** | 主网广播前必须通过 | PRD §11 明确 M1 审计先于 M1 上线。若未完成，本计划只交付阶段一（仓库准备 + runbook），**不执行广播**。 |
| D2 | **奖币 `PRIZE_TOKEN_ADDRESS`** | 用原生 USDC `0x8335…`（与本金/收益同币）| 最简、无需新发币与流动性；LiquidationPair 收 USDC 入奖池、付收益 USDC 给清算者，闭环自洽。若选独立 PRIZE 代币，需先部署并配置 mint/流动性。脚本强制必填（R11）。 |
| D3 | **owner 是否转多签 / timelock（R6）** | 默认保持 deployer，上线稳定后再转 | 部署后统一手工交接（PrizePool/PrizeVault 一步、RngRelay 两步 `acceptOwnership`），见 runbook Step 10.5。本计划不改 `Deploy.s.sol`。属 M1 评估项，非阻塞。 |
| D4 | **bug bounty 平台与赏金池** | Immunefi 等，金额自定 | 运营项，runbook 记录链接；披露政策写入现有文档（不新建文件，见 §3.7）。 |

### 1.5 上线硬前置（H，广播前必须完成，均只读可核验）

| # | 前置 | 说明 |
|---|------|------|
| H1 | **VRF key hash 活跃档位核验** | 2 gwei 档可能已不活跃（oracle 不监听），`requestDraw` 会永久不被 fulfill（对应 R3 liveness）。广播前用官方文档 + 链上 `getConfig` 确认当前活跃档位与 gas 区间。 |
| H2 | **主网 StataToken 收益预期评估** | 若 Aave USDC 借贷需求低，StataToken APY 近零 → `drawAmount≈0`、奖池空转。上线前查主网 StataToken 当前 APY，确认「有奖可抽」前提成立。 |
| H3 | **keeper 清算本金准备** | D2 选 USDC 作奖币时，keeper 清算需持有 USDC 出价买 yield（非测试网可 `mint` 的 MockERC20）。需预充并持续补足 USDC 清算本金，否则清算空转、收益滞留、无法注入奖池。 |
| H4 | **subgraph 主网部署成本确认** | The Graph Studio 免费层通常不含主网，Base 主网 subgraph 需升级去中心化网络（质押 GRT）。上线前确认 GRT 成本与 curator 决策。 |

---

## 2. 改动文件清单

### 阶段一（agent 执行，仓库改动）

| 文件 | 改动类型 | 说明 |
|------|----------|------|
| `scripts/deploy-mainnet.sh` | **新增** | Base 主网（8453）部署包装，仿 deploy-testnet.sh；强制必填项；`cast code` 预检 VRF；`DRY_RUN` 模式；禁止 `DRAW_PERIOD_OFFSET`；部署后回填 `frontend/.env.local`（chainId=8453）。 |
| `package.json`（根）| 编辑 | 加 `"deploy:mainnet": "bash scripts/deploy-mainnet.sh"`。 |
| `frontend/src/lib/config/chains.ts` | 编辑 | 引入 `base`；`DEFAULT_CHAIN_ID === 8453` 时返回 `[base, baseSepolia, foundry]`。31337/84532 分支不变。 |
| `frontend/.env.example` | 编辑 | 注释补充 8453 为可选目标链。 |
| `docs/architecture/deployment.md` | 编辑 | 更新 8453 用途描述；链配置表；新增「Base 主网部署步骤（runbook）」；Aave 参考地址表加「Base 主网 VRF v2.5」子表；注明 `BASE_RPC_URL` 复用；加安全披露/bug bounty 小节。 |
| `docs/project-status.md` | 编辑（阶段二后）| 部署完成后更新：版本号、commit、P3-3 行、迭代表、硬证据表、G7 M1 进展。**此步在阶段二完成后做**，阶段一只在计划内记录。 |
| `docs/audit/known-risks.md` | 编辑（阶段二后）| R11 主网奖币风险在脚本强制必填后关闭/降级；主网上线后更新 R 表状态。 |

### 阶段二（用户执行，回填 + 上线，非 agent 广播）

| 文件 | 改动 | 时机 |
|------|------|------|
| `packages/contracts/src/deployments.ts` | 回填 `DEPLOYMENTS[8453]`（真实 9 地址 + subgraphUrl）| 主网部署并验证后 |
| `subgraph/networks.json` | 新增 `8453` 条目（network=`base`，startBlock=部署块，真实 4 地址）| 主网部署后 |
| `subgraph/subgraph.yaml` | `SUBGRAPH_NETWORK=8453` 重新渲染（生成产物，CI 校验同步）| 主网 subgraph 部署前 |
| `docs/architecture/deployment.md` | 回填主网真实地址到「已部署地址」节 | 主网部署后 |

---

## 3. 实施步骤（依赖有序）

### 阶段一 · 仓库上线准备

#### Step 1 · 明确 owner 交接策略（不新增脚本逻辑）
- **不改 `Deploy.s.sol`**：三合约 owner 机制不同（PrizePool `Ownable(msg.sender)`、PrizeVault 构造器 `owner_`、RngRelay `ConfirmedOwner(msg.sender)` 两步交接），为首次主网部署引入 `OWNER_ADDRESS` 脚本逻辑易错且非必要。
- owner 交接统一走**部署后手工 `transferOwnership`**（见阶段二 Step 10.5），上线稳定后再执行，与 D3 一致。
- 审计范围不变（`contracts/src/**` 与 `script/Deploy.s.sol` 均不改）。

#### Step 2 · 新建 `scripts/deploy-mainnet.sh`
仿 [deploy-testnet.sh](../scripts/deploy-testnet.sh) 的结构（RPC 预检 → 配置完整性 → forge script → 提取地址 → 回填 env → 打印下一步），针对 8453：
- **必填（缺则 exit 1）**：`BASE_RPC_URL`、`DEPLOYER_PRIVATE_KEY`、`VRF_SUB_ID`、`VRF_COORDINATOR`、`VRF_KEY_HASH`、`PRIZE_TOKEN_ADDRESS`、收益源（`YIELD_VAULT_ADDRESS` 或 `AAVE_POOL`+`AAVE_ATOKEN`）。
- **默认值（稳定且已验证，允许 env 覆盖）**：`USDC_ADDRESS=0x8335…`、`YIELD_VAULT_ADDRESS=0x4EA7…`（StataToken 主路径）。
- **VRF 安全预检**：`cast code $VRF_COORDINATOR --rpc-url $BASE_RPC_URL` 返回 `0x`（无代码）→ exit 1 并提示核对官方文档（防陈旧地址）。
- **禁止 `DRAW_PERIOD_OFFSET`**：主网首笔开奖应在部署后 ~24h（`nextDrawStart`），符合设计；检测到非空则 exit 1 提示「主网勿设 offset」。
- **`DRY_RUN=1` 模式**：forge script 不带 `--broadcast`（零成本模拟排错）；不写 `.env.local`，仅打印。
- 部署后自动回填 `frontend/.env.local`：`NEXT_PUBLIC_CHAIN_ID=8453`、`NEXT_PUBLIC_RPC_URL=$BASE_RPC_URL`、9 个地址；保留已有 `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID`。
- 打印接线校验命令（`cast call drawManager` / `subId` / `pendingRequestId`）与下一步。
- `set -euo pipefail`，注释自文档化。

#### Step 3 · 根 `package.json` 加 `deploy:mainnet` script
```json
"deploy:mainnet": "bash scripts/deploy-mainnet.sh"
```

#### Step 4 · 前端 `chains.ts` 支持 Base 主网
```ts
import { base, baseSepolia, foundry } from "wagmi/chains";
const DEFAULT_CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? "31337");
export const chains: [Chain, ...Chain[]] =
  DEFAULT_CHAIN_ID === 8453 ? [base, baseSepolia, foundry] :
  DEFAULT_CHAIN_ID === 84532 ? [baseSepolia, foundry] :
  [foundry, baseSepolia];
```
- 保持现有 31337/84532 行为不变。
- 验证：`base` 在当前 wagmi v2 版本中导出存在（`frontend:build` 通过即确认）。

#### Step 5 · `frontend/.env.example` 注释更新
`NEXT_PUBLIC_CHAIN_ID` 注释补充：`31337 本地 / 84532 Base Sepolia / 8453 Base 主网`。

#### Step 6 · `docs/architecture/deployment.md` 主网 runbook
- 更新开头第 3 行与「链配置」表：8453 用途从「仅 fork 测试」改为「主网部署」。
- 新增「## Base 主网部署步骤（runbook）」节，内容即阶段二清单（见 §3），含前置条件、dry-run、广播、后验、SSOT 回填、subgraph 主网、keeper 主网、bug bounty。
- 在「Aave 参考地址」下新增「Base 主网 VRF v2.5」子表（§1.3 已核实值 + 重验警示 + H1 活跃档位核验提示）。
- 环境变量清单：注明 `BASE_RPC_URL` 现也用于主网部署。
- 新增「安全披露与 Bug Bounty」小节：披露邮箱/渠道、严重等级、赏金范围（占位待 D4 确认），指向 Immunefi 等平台。

### 阶段二 · 上线执行（用户操作，runbook 写入 deployment.md）

#### Step 7 · 主网部署前置（用户）
1. **审计通过确认**（D1）：未通过则止步于此；确认审计范围覆盖部署脚本（`Deploy.s.sol` 当前版本），阶段一仓库改动仍可合入。
2. **VRF key hash 活跃档位核验**（H1）：确认当前活跃档位（2/30/150 gwei 中哪档 oracle 在监听），否则 `requestDraw` 永久不被 fulfill。
3. **主网收益预期评估**（H2）：查 StataToken 当前 APY，确认「有奖可抽」前提成立；近零则评估备用收益源或延迟上线。
4. 部署账户充值：Base 主网 ETH（gas）+ 原生 USDC ≥ `PRIZE_VAULT_BUFFER`（默认 5 USDC，播种 rounding buffer）；若用 AAVE 适配器回退路径另需 `AAVE_ADAPTER_SEED`（默认 1000 USDC）。
5. **VRF 订阅**：在 [vrf.chain.link](https://vrf.chain.link) 建 v2.5 订阅 → 选 Base 主网 → 注资 ETH（native payment，建议 ≥0.1 ETH）→ 记 `subId`。
6. **奖币决策**（D2）：确认 `PRIZE_TOKEN_ADDRESS`（推荐原生 USDC）。
7. **StataToken 份额检查**：`cast call 0x4EA7… "totalSupply()(uint256)" --rpc-url $BASE_RPC_URL` 应 > 0（主网 fork 已验证；若为 0 须先 seed，R4）。
8. **VRF 地址重验**：`cast code 0xd5D5…` 有代码；与官方文档核对 key hash。

#### Step 8 · dry-run（零成本，可由 agent 协助执行，需用户提供 BASE_RPC_URL）
```bash
BASE_RPC_URL=<RPC> DEPLOYER_PRIVATE_KEY=0x<部署账户私钥> \
USDC_ADDRESS=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
YIELD_VAULT_ADDRESS=0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc \
PRIZE_TOKEN_ADDRESS=<奖币> \
VRF_COORDINATOR=0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634 \
VRF_KEY_HASH=<选定 key hash> VRF_SUB_ID=<id> \
DRY_RUN=1 pnpm deploy:mainnet
```
预期：forge 模拟成功不 revert，打印 9 个地址（模拟值）。失败则按报错修正配置，**不进入 Step 9**。

#### Step 9 · 真实广播（用户执行，agent 不参与发交易）
去掉 `DRY_RUN=1` 执行 `pnpm deploy:mainnet`。记录输出 9 地址 + 部署区块号。

#### Step 10 · 部署后必做（用户，agent 可协助读链核验）
1. **VRF consumer 注册**：在 vrf.chain.link 把 RngRelay 加为订阅 consumer（或订阅 owner 调 `addConsumer(subId, rngRelay)`）。
2. **接线校验**：`cast call $POOL "drawManager()(address)"` == RngRelay；`cast call $RNG_RELAY "subId()(uint256)"` == VRF_SUB_ID；`cast call $RNG_RELAY "pendingRequestId()(uint256)"` == 0。
3. **不变量冒烟**：小额 `deposit` → `redeem` roundtrip；`cast call` 验证 `totalAssets() >= totalSupply()`（零损失）、`TwabController.totalSupply() == PrizeVault.totalSupply()`（份额守恒）。确认 buffer 已播种（部署脚本自动转 5 USDC）。
4. **开奖冒烟**：启动 keeper（先 dry-run，再生产），等 `nextDrawStart`（~24h）自动 `requestDraw` → VRF 回调；用 `cast tx <回调hash>` 验证 `DrawFulfilled`+`DrawAwarded`。主网不可 warp，首笔需等真实周期。
5. **owner 交接**（D3，可选，上线稳定后再做）：PrizePool/PrizeVault 用 OZ `transferOwnership`（一步到位）：`cast send $POOL "transferOwnership(address)" $MULTISIG`、`cast send $VAULT "transferOwnership(address)" $MULTISIG`。RngRelay 用**两步**：`cast send $RNG_RELAY "transferOwnership(address)" $MULTISIG`（仅提议）→ 由多签 `cast send $RNG_RELAY "acceptOwnership()"`（完成）。注意 `transferOwnership` 不可转给自己（deployer 转自己会 revert）。

#### Step 11 · 回填 SSOT 与前端（用户确认地址后，agent 执行编辑）
- `packages/contracts/src/deployments.ts`：加 `DEPLOYMENTS[8453]`（9 真实地址；subgraphUrl 待 Step 12 后补）。
- `subgraph/networks.json`：加 `8453`（network=`base`，startBlock=部署块号，4 个真实 dataSource 地址）。
- `subgraph/subgraph.yaml`：`SUBGRAPH_NETWORK=8453 pnpm subgraph:render` 重渲染（CI 校验与模板同步）。
- `docs/architecture/deployment.md`「已部署地址」节回填 8453。
- 跑 `pnpm contracts:abis` 确认 ABI 无 diff、`pnpm frontend:build`（NEXT_PUBLIC_CHAIN_ID=8453）通过。

#### Step 12 · 主网 subgraph 部署（用户）
- 按 [subgraph/ARCHITECTURE.md](../subgraph/ARCHITECTURE.md) runbook：`SUBGRAPH_NETWORK=8453 pnpm subgraph:build` → `graph deploy` 到去中心化网络（Base 主网通常需质押 GRT，成本见 H4；Studio 免费层可能不含主网）。
- 部署后回填端点到 `DEPLOYMENTS[8453].subgraphUrl`。
- 验证：从 startBlock 回扫，`draws`/`drawRequests` 正确落库（首笔 draw 可能尚未开奖，drawRequests 应有 pending 记录）。

#### Step 13 · 前端主网构建与部署（用户）
- `NEXT_PUBLIC_CHAIN_ID=8453` + WalletConnect projectId → `pnpm frontend:build` → 部署到托管（Vercel/自托管）。
- 验证页面解析 `DEPLOYMENTS[8453]` 成功、奖池/历史开奖展示正常。

#### Step 14 · keeper 主网上线（用户）
- `keeper/.env`：`RPC_URL` 主网 RPC、`PRIVATE_KEY`（清算钱包，需持 ETH gas + **USDC 清算本金**——D2 选 USDC 作奖币时，keeper 出价买 yield 用的是 USDC，而非测试网可 `mint` 的 MockERC20；见 H3）。
- 先 `LIQUIDATION_DRY_RUN=true pnpm keeper:start` 验证只读启动 + 地址解析（`getDeployment(8453)`）。
- 再生产：`pnpm keeper:start`，systemd/pm2 常驻（见 deployment.md「keeper 运行」）。
- 观察 ≥1 个完整开奖周期：无 spurious bump、退避不误触发、drawId 正常递增（V6 soak 已在测试网验证主网代码路径）。

#### Step 15 · bug bounty 上线（用户，D4）
- 在 Immunefi 等平台提交；把披露政策与链接写入 `docs/architecture/deployment.md`「安全披露与 Bug Bounty」节（agent 执行文档更新）。

#### Step 16 · 后验文档收口（agent）
- `docs/project-status.md`：版本号 +1、更新快照 commit、P3-3 行标 ✅、迭代表新增一行、硬证据表加主网部署+VRF 开奖+subgraph 主网行、G7 M1 进展更新。
- `docs/audit/known-risks.md`：R11 关闭（脚本强制主网必填真实奖币）；R6 若转多签则降级。
- `docs/testing/manual-e2e-v2.1.md`：追加主网上线执行记录（仿 §7.2 格式）。

---

## 4. 验证

### 阶段一仓库改动验证（agent 可执行）
| # | 验证 | 命令 | 预期 |
|---|------|------|------|
| V1 | 合约编译 + 测试 | `pnpm contracts:test` | 61 passed / 0 failed / 1 skipped（仅改 script，src 不变，测试不回归）|
| V2 | ABI 无漂移 | `pnpm contracts:abis && git diff --exit-code -- packages/contracts/src/abis subgraph/abis` | 无 diff（仅改 Deploy.s.sol 不影响 ABI）|
| V3 | 脚本语法 | `bash -n scripts/deploy-mainnet.sh` | 通过 |
| V4 | 前端构建 | `NEXT_PUBLIC_CHAIN_ID=8453 pnpm frontend:build` | Next 编译 + TS strict 通过；`base` 链导入无类型错；需实测确认 SSR 下 `getDeployment(8453)` 不抛（chainId 默认 31337 时不触碰 8453）|
| V5 | keeper 类型门 | `pnpm keeper:build` | 通过（keeper 未改）|
| V6 | subgraph 构建（默认 84532）| `pnpm subgraph:build` | 全绿；`subgraph.yaml` 重渲染无 diff |
| V7 | CI 全绿 | push/PR 触发 `.github/workflows/ci.yml` | 四 job 全绿 |

### 阶段二上线验证（用户执行，关键硬门禁）
| # | 验证 | 通过标准 |
|---|------|----------|
| V8 | dry-run 模拟 | `DRY_RUN=1 pnpm deploy:mainnet` 不 revert，9 地址齐全 |
| V9 | 接线 | `drawManager()==rngRelay`、`subId()==VRF_SUB_ID`、`pendingRequestId()==0` |
| V10 | 不变量冒烟 | `deposit→redeem` 成功；`totalAssets>=totalSupply`、`totalSupply(TWAB)==totalSupply(Vault)` |
| V11 | 首笔开奖 | keeper 自动 `requestDraw` → VRF 回调 → `DrawFulfilled`+`DrawAwarded`，drawId 0→1 |
| V12 | subgraph 主网 | 从 startBlock 回扫无 mapping 错误，事件落库正确 |
| V13 | 前端主网 | 页面正常展示、钱包连 Base 主网、存/取/领奖可用 |
| V14 | keeper 主网 | ≥1 开奖周期无异常，drawId 递增、清算正常 |

---

## 5. 风险与应对

| 风险 | 应对 |
|------|------|
| **主网广播不可逆、涉用户资金** | 阶段一 agent 只做仓库准备，**绝不代发主网交易**；广播由用户用部署密钥执行；必须先过 V8 dry-run 与 D1 审计门禁 |
| **VRF Coordinator 地址陈旧复发（曾发生于 84532）** | 脚本对 `VRF_COORDINATOR` 做 `cast code` 预检，无代码 exit 1；不给可能过期的硬编码兜底；runbook 强制与官方文档核对 |
| **主网误用 MockERC20 奖币（R11）→ 奖池被无限注入** | `deploy-mainnet.sh` 强制 `PRIZE_TOKEN_ADDRESS` 必填（脚本层把关）；不改合约以免破坏测试网联调 |
| **owner 公平性中心化（R6）** | 默认 deployer，上线稳定后手工 `transferOwnership` 到多签；PrizePool/PrizeVault 一步、RngRelay 两步 `acceptOwnership`；runbook Step 10.5 记录 |
| **VRF key hash 档位不活跃 → 开奖永久停摆（R3 liveness）** | 广播前核验当前活跃档位（H1）；key hash 用错会导致 `requestDraw` 不被 fulfill；dry-run（mock coordinator）无法覆盖此风险 |
| **主网收益近零 → 奖池空转** | 上线前评估 StataToken APY（H2）；收益不足时考虑备用收益源或延迟上线 |
| **keeper 清算本金不足 → 收益滞留无法入奖池** | 预充并持续补足 USDC 清算本金（H3）；监控 keeper 本金余额告警 |
| **subgraph 主网 GRT 成本/质押** | 上线前确认（H4）；如需去中心化网络先备好 GRT 与 curator |
| **StataToken 首充通胀攻击（R4）** | 主网 StataToken `totalSupply>0`（已验证）无窗口；脚本对 `totalSupply==0` 打印警告并阻止开放存款提示；runbook 预检 |
| **取整破缺零损失（R1）** | `Deploy.s.sol` 自动播种 5 USDC buffer（主网 fork 验证 delta=2 被吸收）；V10 冒烟强校验 `totalAssets>=totalSupply` |
| **审计未完成即上线** | 列为阶段二硬前置（D1）；未通过则只交付阶段一，不广播 |
| **前端 `base` 链导入/构建问题** | V4 在阶段一即验证 `frontend:build`；wagmi v2 锁定版本含 `base` 导出 |
| **subgraph 主网 startBlock 取值不当导致回扫不全/过慢** | startBlock 取部署块号（可前推少量），runbook 明确；Studio 支持 Base 主网 |
| **keeper 主网 gas 估算/卡住** | 已由 R9 硬化（V6 soak 通过）解决；阶段二先 dry-run 再生产 |

---

## 6. 不在本计划范围

- M2/M3 功能：多资产、多 vault、Claimer、自动派奖、无许可 vault factory、PFDA（见 PRD §11）。
- 实际委托第三方审计（运营项；D1 仅确认其是否完成）。
- keeper 容器化 Dockerfile / 进程监控告警（上线后运维，deployment.md 已列可选）。
- 合约源码改动（`contracts/src/**` 与 `script/Deploy.s.sol`）——本计划不改合约（含部署脚本），审计范围不变；owner 交接走部署后手工 `transferOwnership`。
- 新建独立 `SECURITY.md`（项目规则不主动新建文档；披露政策写入现有 deployment.md，如用户明确要求可单独建）。

---

## 7. 对用户的确认请求（批准时请一并回复）

1. **D1 审计**：第三方审计是否已完成？（决定阶段二是否启动广播）
2. **D2 奖币**：确认用原生 USDC `0x8335…` 作为 `PRIZE_TOKEN_ADDRESS`？
3. **D3 owner**：是否保持 deployer 上线稳定后再手工转多签？（本计划已不提供部署时交接；若你仍希望在部署时交接，需另行讨论是否引入脚本改动）
4. **D4 bug bounty**：平台与赏金范围是否已定？
5. 是否同意 agent 只执行阶段一（仓库准备 + runbook），阶段二广播由你操作、agent 协助 dry-run 与读链后验？
