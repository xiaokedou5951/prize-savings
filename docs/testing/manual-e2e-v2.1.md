# 手工端到端联调手册 v2.1（Base Sepolia 本地 Fork）

> 回答的问题：**在「本地 mock / 本地 Aave 适配器 / Base Sepolia 本地 Fork（真实 StataToken）」三种收益源部署下，把「存款 → 收益 → 清算入池 → 开奖 → 派奖 → 赎回」整条链路手工走通。**
>
> v2（[manual-e2e-v2.md](manual-e2e-v2.md)）的路径 C 直连真实 Base Sepolia 测试网，需水龙头、受出块速度限制、无法 `evm_increaseTime`。v2.1 将「真实收益源」改为 **anvil 本地 fork Base Sepolia**：状态来自真实测试网（StataToken / Aave Pool / USDC 均为官方地址），但跑在本地，可免费获取测试币、可快进时间。fork **保持 chainId 84532 不覆盖**，完整走 `Deploy.s.sol` 非本地安全分支；前端需临时把 `baseSepolia` 链的 RPC 指向本地 fork（§5.4.1）。合约不变量的自动化证明仍在 `contracts/test/`，本手册只做**跨模块手工回归**。部署细节 SSOT 是 [../architecture/deployment.md](../architecture/deployment.md)，收益源取舍见 [ADR-0005](../decisions/ADR-0005-yield-source-stata-first.md)。

---

## 1. 范围与路径矩阵

M0 集成后收益源由部署期环境变量三档回退决定（[Deploy.s.sol](../../contracts/script/Deploy.s.sol)）：

| 路径 | 链 / chainId | 触发条件 | YvType | 收益模拟方式 |
|------|--------------|----------|--------|--------------|
| A · 本地 mock | anvil 31337（无 fork） | 无收益源配置 | `mock` | 直接向 `MockERC4626` 捐赠 USDC |
| B · 本地适配器 | anvil 31337（无 fork） | `AAVE_POOL` + `AAVE_ATOKEN` | `aave-adapter` | `MockAToken.accrue(adapter, amount)` |
| **C · 本地 fork StataToken** | **anvil fork Base Sepolia（保持 84532，不覆盖链 ID）** | `USDC_ADDRESS` + `YIELD_VAULT_ADDRESS` = 官方地址 | `stata` | Aave 真实利率，**惰性计息**，需 poke |
| D · 真实测试网（仅生产验证） | Base Sepolia 84532 | 同 C，`BASE_SEPOLIA_RPC_URL` 指真实节点 | `stata` | 同 C，但不可 warp、需等真实出块 |

> 路径 C 是 v2.1 的重点：**fork 把真实 Base Sepolia 的状态拉到本地**，因此 `USDC` / `StataToken` / `Aave Pool` 都是真实合约与真实存量（`totalSupply > 0`，无通胀攻击窗口）。fork **不覆盖链 ID**，保持 84532，从而完整验证 `Deploy.s.sol` 的非本地分支（缺 `USDC_ADDRESS` / 收益源即 revert 等安全分支）。代价是前端需临时把 `baseSepolia` 链的 RPC 指向本地 fork（见 §5.4）。
>
> 三条路径的 PrizeVault / PrizePool / LiquidationPair 逻辑完全相同，差异仅在收益源如何产生 `liquidatableBalanceOf()`。路径 A 是日常联调默认；路径 B 验证适配器资金流与 seed；路径 C 验证真实 Aave 的惰性计息行为。

覆盖：

- 双链启动、部署、部署清单生成、钱包接入。
- 前端写路径：存款（approve + deposit）、赎回（withdraw）、领奖（claimPrize）。
- `cast` 模拟 keeper：注入收益、清算、快进时间、开奖。
- 三条全局不变量链上抽检：零损失 / 份额守恒 / TWAB 只读追溯。
- 真实 Aave 特有行为：惰性计息（warp 无效、poke 后收益才到账）。

不做：真实 keeper 进程、subgraph、多 vault。

---

## 2. 公共前置

| 项 | 要求 |
|----|------|
| 工具链 | node ≥ 20、pnpm 10.33、foundry 1.5.1+（`anvil/forge/cast`） |
| 浏览器 | MetaMask（或任意 injected 钱包） |
| 端口 | 8545（anvil）、3000（Next dev）空闲 |
| 构建 | `pnpm install` 已执行 |
| 路径 C 额外 | `BASE_SEPOLIA_RPC_URL`（任意公开 Base Sepolia RPC，如 PublicNode / Alchemy；仅用于 fork 拉取状态，**不发交易到真实链**） |

anvil 预置账户（公开测试私钥，**严禁用于真实网络**。fork 模式下这些账户仍有 10000 ETH 用于 gas）：

| 角色 | 地址 | 私钥 |
|------|------|------|
| #0 部署者 / drawManager / 清算者 | `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266` | `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80` |
| #1 普通用户（导入浏览器） | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` | `0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d` |
| #2 可选第二用户 / poke 触发者 | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` | `0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a` |

公共终端变量（路径 A/B/C 通用，RPC 均为 `http://127.0.0.1:8545`）：

```bash
export RPC=http://127.0.0.1:8545
export PK0=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
export PK1=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
export PK2=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a
export USER1=0x70997970C51812dc3A010C7d01b50e0d17dc79C8
export USER2=0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
export LIQ=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
```

从部署清单读取 9 个地址（短变量供后续 cast 命令复用；存在 `<chainId>.local.json` 时会整套覆盖正式清单）。路径 A/B 用默认的 31337；路径 C（本地 fork 84532）在 §5.4 部署后执行 `CHAIN=84532` 重跑本块：

```bash
CHAIN=${CHAIN:-31337}
eval "$(node scripts/sync-deployments.mjs show "$CHAIN" --shell)"
# 只读核对单字段：node scripts/sync-deployments.mjs show "$CHAIN" --field prizePool
```

---

## 3. 路径 A：本地 mock 收益源（默认联调）

> 与 v1/v2 完全一致，此处仅给精简版，完整 TC 与边界用例见 [manual-e2e-v2.md §3](manual-e2e-v2.md#3-路径-a本地-mock-收益源默认联调)。

### 3.1 起链 + 部署

```bash
# 终端 1：起链（注入 Multicall3）
lsof -ti:8545 | xargs kill 2>/dev/null; sleep 1
pnpm chain

# 终端 2：默认 mock 路径部署，写入 gitignored 的 31337.local.json（不入库）
pnpm deploy:local
```

预期：输出 9 地址 + `YvType : mock`，并写入 `packages/contracts/deployments/31337.local.json`；重跑 §2 的 `show` eval 后 `$USDC`/`$POOL` 等变量为本次部署地址。

### 3.2 存款 / 收益 / 清算 / 开奖 / 领奖

完整步骤见 v2 §3.2–§3.3。核心命令摘要：

```bash
# 存款
cast send $USDC "mint(address,uint256)" $USER1 1000000000 --rpc-url $RPC --private-key $PK1
# 前端 /vault 存入 1000

# 捐赠收益 → 清算 → 开奖 → 领奖
cast send $USDC "mint(address,uint256)" $YIELD 100000000 --rpc-url $RPC --private-key $PK0
cast send $PRIZE "mint(address,uint256)" $LIQ $(cast max-uint) --rpc-url $RPC --private-key $PK0
cast send $PRIZE "approve(address,uint256)" $PAIR $(cast max-uint) --rpc-url $RPC --private-key $PK0
AVAIL=$(cast call $VAULT "liquidatableBalanceOf()(uint256)" --rpc-url $RPC | awk '{print $1}')
cast send $PAIR "swapExactAmountOut(uint256,address)" $AVAIL $LIQ --rpc-url $RPC --private-key $PK0
cast rpc evm_increaseTime 86400 --rpc-url $RPC && cast rpc evm_mine --rpc-url $RPC
cast send $RNG_RELAY "requestDraw()" --rpc-url $RPC --private-key $PK0
REQ_ID=$(cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $RPC)
cast send $VRF "fulfillRandomWords(uint256,address)" $REQ_ID $RNG_RELAY --rpc-url $RPC --private-key $PK0
```

---

## 4. 路径 B：本地 aave-adapter 收益源

> 验证自研 `AaveYieldVault` 适配器的资金流、seed 首充、`MockAToken.accrue` 计息。与 v2 §4 完全一致，此处略。完整步骤见 [manual-e2e-v2.md §4](manual-e2e-v2.md#4-路径-b本地-aave-adapter-收益源)。

---

## 5. 路径 C：Base Sepolia 本地 Fork（真实 StataToken）

> **v2.1 核心路径**。fork 真实 Base Sepolia 状态到本地，使用官方 USDC StataToken 作为收益源，验证 Aave 惰性计息：`evm_increaseTime` 不推进 `liquidityIndex`，必须有一笔状态变更交易（poke）后收益才体现在 `liquidatableBalanceOf()`。

### 5.1 Base Sepolia 官方地址（fork 状态来源）

来源：[bgd-labs/aave-address-book](https://github.com/bgd-labs/aave-address-book)（与 [deployment.md](../architecture/deployment.md) 一致）。

| 角色 | 地址 |
|------|------|
| USDC（测试币） | `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f` |
| Aave Pool | `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27` |
| USDC StataToken（收益源） | `0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a` |

### 5.2 起 fork 链（终端 1，常驻）

fork 拉取 Base Sepolia 状态到本地，**不覆盖链 ID**，保持 84532，从而完整走 `Deploy.s.sol` 的非本地安全分支。真实 StataToken / Aave / USDC 合约以其官方地址存在于 fork 状态中。

```bash
export BASE_SEPOLIA_RPC_URL=https://base-sepolia-rpc.publicnode.com

lsof -ti:8545 | xargs kill 2>/dev/null; sleep 1
# 方式一：复用 start-anvil.sh（自动处理 Multicall3 注入 + 进程清理；不传 --chain-id）
bash scripts/start-anvil.sh --fork-url "$BASE_SEPOLIA_RPC_URL"

# 方式二：直接 anvil（fork 自带 Multicall3，无需注入）
# anvil --fork-url "$BASE_SEPOLIA_RPC_URL"
```

验证 fork 成功（链 ID 保持 84532，且拉到了真实合约代码）：

```bash
cast chain-id --rpc-url $RPC           # 84532（保持原链 ID）
cast code 0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a --rpc-url $RPC | head -c 20
# 预期：非 0x（StataToken runtime code 已 fork 到本地）
cast call 0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a "totalSupply()(uint256)" --rpc-url $RPC
# 预期：> 0（真实 StataToken 已有存量供应，无通胀攻击窗口）
```

### 5.3 获取测试 USDC（无需水龙头）

fork 上 anvil 预置账户只有 ETH，没有真实 Base Sepolia USDC。用 `anvil_impersonateAccount` 冒充一个 USDC 大户转账即可。**首选 Aave Pool**（用户存入的 USDC 由 Pool 托管）：

```bash
export BASE_USDC=0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f
export AAVE_POOL=0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27

# 1) 确认 Aave Pool 持有 USDC（应为正数）
cast call $BASE_USDC "balanceOf(address)(uint256)" $AAVE_POOL --rpc-url $RPC

# 2) 冒充 Pool，给部署者与用户各转 1000 USDC（6 位小数）
cast rpc anvil_impersonateAccount $AAVE_POOL --rpc-url $RPC

# 2a) 查 AAVE_POOL 的 ETH 余额（fork 上真实 Pool 合约通常为 0）
cast balance $AAVE_POOL --rpc-url $RPC
# 若为 0，则充 ETH 付 gas（--unlocked 只免签名不免 gas；不充会报 "Out of gas: allowance: 0"）
# 注意：anvil_setBalance 接收十六进制。1 ETH = 10^18 wei = 0xDE0B6B3A7640000，
#       勿用 0x1000000000000000000（那是 2^72 ≈ 4722 ETH）。
cast rpc anvil_setBalance $AAVE_POOL $(cast to-hex $(cast to-wei 1 ether)) --rpc-url $RPC
cast balance $AAVE_POOL --rpc-url $RPC   # 校验 = 1000000000000000000

cast send $BASE_USDC "transfer(address,uint256)" $LIQ   1000000000 --from $AAVE_POOL --unlocked --rpc-url $RPC
cast send $BASE_USDC "transfer(address,uint256)" $USER1 1000000000 --from $AAVE_POOL --unlocked --rpc-url $RPC
cast send $BASE_USDC "transfer(address,uint256)" $USER2  100000000 --from $AAVE_POOL --unlocked --rpc-url $RPC
cast rpc anvil_stopImpersonatingAccount $AAVE_POOL --rpc-url $RPC

# 3) 校验
cast call $BASE_USDC "balanceOf(address)(uint256)" $USER1 --rpc-url $RPC   # = 1000000000
```

> **若 Aave Pool USDC 不足**：换一个大户。可在 Base Sepolia 区块浏览器查 USDC top holders，或冒充任意 `balanceOf > 0` 的地址。`anvil_impersonateAccount` 对 EOA 与合约均有效。
>
> **极端回退**：用 `anvil_setStorageAt` 直接改写 USDC `balances` mapping。Circle FiatToken（代理）的 `balances` mapping 在实现合约 slot 0，计算方式：
> ```bash
> # slot = keccak256(abi.encode(owner, uint256(0)))
> SLOT=$(cast keccak $(cast abi-encode "address,uint256" $USER1 0))
> cast rpc anvil_setStorageAt $BASE_USDC $SLOT 0x000000000000000000000000000000000000000000000000000000003b9aca00 --rpc-url $RPC
> ```
> （`0x3b9aca00` = 1e9 = 1000 USDC；不同 FiatToken 实现版本 slot 可能不同，优先用 impersonation。）

### 5.4 部署（stata 主路径，走非本地分支）

因 fork 保持 `chainId = 84532`，`Deploy.s.sol` 的 `isLocal = false`，必须显式提供 `USDC_ADDRESS`、收益源 **与 VRF 配置**，否则脚本 revert（这正是要验证的非本地安全分支）。

> ⚠️ fork 上的真实 VRF Coordinator 不会回调（fork 是本地链，无 Chainlink 预言机监听）。路径 C 必须**先在 fork 上部署一个 `VRFCoordinatorV2_5Mock`**，创建订阅并把 RngRelay 指向它，开奖时用 mock 的 `fulfillRandomWords` 手动触发回调（与路径 A 一致）。真实测试网（路径 D）才用官方 Coordinator。

**先部署 VRF mock 到 fork（终端 2）**：

```bash
export BASE_USDC=0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f

# 部署 mock（构造参数同本地：baseFee=0, gasPrice=1e9, weiPerUnitLink=1e18）
forge create @chainlink/contracts/src/v0.8/vrf/mocks/VRFCoordinatorV2_5Mock.sol:VRFCoordinatorV2_5Mock \
  --root contracts --rpc-url $RPC --private-key $PK0 \
  --constructor-args 0 1000000000 1000000000000000000
# 记下输出的合约地址 → export VRF=<mock 地址>

# 创建订阅，从 SubscriptionCreated 事件取 subId
SUB_ID=$(cast send --rpc-url $RPC --private-key $PK0 --json $VRF "createSubscription()(uint256)" \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['logs'][0]['topics'][1])")
# 注资（mock 用 ETH 原生支付）
cast send --rpc-url $RPC --private-key $PK0 --value 10ether $VRF "fundSubscriptionWithNative(uint256)" $SUB_ID
export VRF SUB_ID
```

> `VRF_KEY_HASH` 在 mock 上可任意非零值（mock 不校验）；`deploy-testnet.sh` 已内置 Base Sepolia 真实 keyHash 默认值，传不传均可。

**再部署合约**：使用 `deploy-testnet.sh`，把 `BASE_SEPOLIA_RPC_URL` 指向**本地 fork**，并传入上一步的 mock VRF 与订阅：

```bash
BASE_SEPOLIA_RPC_URL=http://127.0.0.1:8545 \
LOCAL_OVERRIDE=1 \
DEPLOYER_PRIVATE_KEY=$PK0 \
USDC_ADDRESS=$BASE_USDC \
YIELD_VAULT_ADDRESS=0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a \
VRF_COORDINATOR=$VRF \
VRF_SUB_ID=$SUB_ID \
  pnpm deploy:testnet
# PRIZE_TOKEN_ADDRESS 留空 → 部署 MockERC20 奖币（奖币不在本金路径，测试网允许）
# RngRelay 部署时已通过 env 注入 subId；无需再 setSubId（与本地路径不同）

# 部署后：把 RngRelay 加为 mock 订阅的 consumer（mock 无权限校验，PK0 可直接调）
cast send --rpc-url $RPC --private-key $PK0 $VRF "addConsumer(uint256,address)" $SUB_ID $RNG_RELAY
```

> 若想让首笔 draw 部署后立即可开奖（省去 §5.7 的 warp），可在部署时额外传 `DRAW_PERIOD_OFFSET=$(( $(date +%s) - 86400 + 5 ))`。但注意首笔窗口在过去、无中奖者；路径 C 推荐保留 §5.7 的 warp 方式，以便在窗口内存款后验证中奖/领奖。

预期输出 `YvType : stata` 与 9 个地址。因 RPC 指向 loopback（或显式传了 `LOCAL_OVERRIDE=1`），`deploy-testnet.sh` 把这 9 个地址写入 **gitignored 的 `packages/contracts/deployments/84532.local.json`**，整套覆盖正式 `84532.json`（不会污染已入库的真实测试网清单），同时把 `NEXT_PUBLIC_CHAIN_ID=84532`、`NEXT_PUBLIC_RPC_URL` 写入 `frontend/.env.local`（保留原有 WalletConnect projectId；合约地址不再写 env）。部署后在当前 shell 载入本次 fork 地址：

```bash
# 存在 84532.local.json 时 show 自动整套覆盖正式 84532.json
eval "$(node scripts/sync-deployments.mjs show 84532 --shell)"
node scripts/sync-deployments.mjs show 84532 --field prizePool   # 只读核对
```

> 注意：stata 路径下 Deploy.s.sol 不部署 USDC / YieldVault（直接复用 fork 上的官方合约），部署者 nonce 序列与 mock 路径不同，**31337 确定性地址完全不适用**，必须以本次 `deploy-testnet.sh` 写入的 `84532.local.json` 为准。前端经 `@prize-savings/contracts` 生成的 `getDeployment(84532)` 解析地址；切换 chainId/RPC 或重新部署后必须**重启 `pnpm frontend:dev`**。
>
> **fork 联调结束后恢复真实测试网清单**：删除本地覆盖并重跑生成，然后重启前端：
>
> ```bash
> rm packages/contracts/deployments/84532.local.json
> pnpm contracts:generate
> ```

#### 5.4.1 前端 RPC 指向本地 fork（必需）

wagmi `baseSepolia` 链默认使用公开 Base Sepolia RPC，不会读写本地 fork。需临时让 `baseSepolia` 链的 RPC 指向 localhost。编辑 [chains.ts](../../frontend/src/lib/config/chains.ts)：

```ts
import { baseSepolia, foundry } from "wagmi/chains";
import type { Chain } from "wagmi/chains";

// fork 联调临时覆盖：baseSepolia 指向本地 anvil fork
const baseSepoliaFork = {
  ...baseSepolia,
  rpcUrls: {
    default: { http: ["http://127.0.0.1:8545"] },
    public: { http: ["http://127.0.0.1:8545"] },
  },
} as const;

const DEFAULT_CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? "31337");

export const chains: [Chain, ...Chain[]] =
  DEFAULT_CHAIN_ID === 84532
    ? [baseSepoliaFork, foundry]
    : [foundry, baseSepolia];
```

> 验证完成后必须回滚此改动，避免污染默认 `baseSepolia` 配置（真实测试网部署仍用公开 RPC）。

#### 5.4.2 MetaMask 接入

添加自定义网络：chainId `84532`、RPC `http://127.0.0.1:8545`、货币符号 ETH；导入 anvil #1 私钥（`0x59c6995e...`）。因 fork 链 ID 与真实 Base Sepolia 相同，MetaMask 可能提示「此网络已存在」，直接编辑已有 Base Sepolia 网络的 RPC 为 localhost 即可，验证后改回。

### 5.5 存款与赎回（PrizeVault → StataToken → Aave Pool）

```bash
# 用户存款 1000 USDC（前端 /vault，或 cast）
cast send $USDC "approve(address,uint256)" $VAULT 1000000000 --rpc-url $RPC --private-key $PK1
cast send $VAULT "deposit(uint256,address)" 1000000000 $USER1 --rpc-url $RPC --private-key $PK1

# 验证：PrizeVault 份额 1:1，底层资产已进入 StataToken
cast call $VAULT "balanceOf(address)(uint256)" $USER1 --rpc-url $RPC     # = 1000e6
cast call $VAULT "totalAssets()(uint256)" --rpc-url $RPC                  # >= 1000e6
cast call $VAULT "totalSupply()(uint256)" --rpc-url $RPC                  # = 1000e6
```

事件链：USDC 从用户 → PrizeVault → StataToken（ERC-4626 deposit）→ Aave Pool（`pool.supply`），aToken 铸给 StataToken，StataToken 份额铸给 PrizeVault，pvUSDC 份额铸给用户。

赎回 500：

```bash
cast send $VAULT "redeem(uint256,address,address)" 500000000 $USER1 $USER1 --rpc-url $RPC --private-key $PK1
cast call $USDC "balanceOf(address)(uint256)" $USER1 --rpc-url $RPC     # 回到 500e6
```

### 5.6 惰性计息验证（路径 C 关键差异点）

Aave V3 利率模型为**惰性计息**：`liquidityIndex` 仅在储备发生状态变更交易（supply / withdraw / borrow / repay / liquidation）时推进。纯时间快进（`evm_increaseTime`）不产生任何状态变更，因此 `liquidatableBalanceOf()` 不变。

```bash
# 1) 记录快进前可清算余额（应为 0）
cast call $VAULT "liquidatableBalanceOf()(uint256)" --rpc-url $RPC

# 2) 快进 30 天
cast rpc evm_increaseTime 2592000 --rpc-url $RPC
cast rpc evm_mine --rpc-url $RPC

# 3) 再次读取 —— 仍为 0（惰性计息，warp 无效）
cast call $VAULT "liquidatableBalanceOf()(uint256)" --rpc-url $RPC
```

**poke**：触发任意 Aave USDC 储备的状态变更交易。最便捷的方式是让第二个用户向 PrizeVault 存一笔小额 USDC（路径 `PrizeVault.deposit → stata.deposit → pool.supply`，一笔交易同时推进 `liquidityIndex` 并刷新 StataToken 汇率）：

```bash
cast send $USDC "approve(address,uint256)" $VAULT 1000000 --rpc-url $RPC --private-key $PK2
cast send $VAULT "deposit(uint256,address)" 1000000 $USER2 --rpc-url $RPC --private-key $PK2

# poke 后收益到账
cast call $VAULT "liquidatableBalanceOf()(uint256)" --rpc-url $RPC   # > 0
cast call $VAULT "totalAssets()(uint256)" --rpc-url $RPC              # > totalSupply
```

> 也可直接对 StataToken 做小额存款（`cast send $YIELD "deposit(uint256,address)" 1000000 $LIQ ...`），效果相同。poke 的本质是触发 Aave Pool 的 `updateState`。

### 5.7 清算 / 开奖 / 领奖

后续与路径 A §3.3 完全一致（奖池金额以链上 `liquidatableBalanceOf()` 为准，受 Aave 真实利率影响）：

```bash
# 清算者买入收益（荷兰拍）
cast send $PRIZE "mint(address,uint256)" $LIQ $(cast max-uint) --rpc-url $RPC --private-key $PK0
cast send $PRIZE "approve(address,uint256)" $PAIR $(cast max-uint) --rpc-url $RPC --private-key $PK0
AVAIL=$(cast call $VAULT "liquidatableBalanceOf()(uint256)" --rpc-url $RPC | awk '{print $1}')
cast send $PAIR "swapExactAmountOut(uint256,address)" $AVAIL $LIQ --rpc-url $RPC --private-key $PK0

# 开奖（快进 1 天到 draw 边界；通过 RngRelay 请求 VRF）
cast rpc evm_increaseTime 86400 --rpc-url $RPC && cast rpc evm_mine --rpc-url $RPC
cast send $RNG_RELAY "requestDraw()" --rpc-url $RPC --private-key $PK0
REQ_ID=$(cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $RPC)
cast send $VRF "fulfillRandomWords(uint256,address)" $REQ_ID $RNG_RELAY --rpc-url $RPC --private-key $PK0

# 领奖（单人 TWAB 占多数时三档可领）
cast call $POOL "getClaimableAmount(address,uint8,uint32)(uint256)" $USER1 0 1 --rpc-url $RPC
# 前端 /account 逐行领取，或 cast send $POOL "claimPrize(address,uint8,uint32)" $USER1 0 1 ...
```

### 5.8 清理

```bash
# 停掉 fork anvil（终端 1 Ctrl-C）
# 回滚 frontend/src/lib/config/chains.ts 中 baseSepoliaFork 的临时改动
# 恢复 MetaMask 中 Base Sepolia 网络的 RPC 为公开端点
# 重启普通 anvil 后重新走路径 A，恢复 SSOT 地址
```

---

## 6. 跨路径不变量抽检

三条路径均需满足（自动化证明以 Foundry 为准，此处为链上抽检）：

```bash
# 1. 零损失
cast call $VAULT "totalAssets()(uint256)" --rpc-url $RPC
cast call $VAULT "totalSupply()(uint256)" --rpc-url $RPC
# 预期：totalAssets >= totalSupply

# 2. 份额守恒
cast call $TWAB "totalSupply()(uint256)" --rpc-url $RPC
# 预期：与上面 PrizeVault.totalSupply() 逐字节相等

# 3. TWAB 只读追溯（开奖后再存取款，历史 draw 的可领金额不变）
cast call $POOL "getClaimableAmount(address,uint8,uint32)(uint256)" $USER1 1 1 --rpc-url $RPC
# ... 发生新的存取款 ...
cast call $POOL "getClaimableAmount(address,uint8,uint32)(uint256)" $USER1 1 1 --rpc-url $RPC
# 预期：两次返回值完全相同
```

路径 C 额外抽检：

```bash
# 4. StataToken 存量供应 > 0（无通胀攻击窗口）
cast call $YIELD "totalSupply()(uint256)" --rpc-url $RPC
# 预期：> 0

# 5. 惰性计息：warp 前后 liquidatableBalanceOf 不变，poke 后 > 0
# （见 §5.6）
```

---

## 7. 回归通过标准

- 所选路径的存款 / 赎回 / 清算 / 开奖 / 领奖全链路成功。
- 三条不变量抽检全部满足。
- 金额小数位正确：USDC / pvUSDC 为 6 位、PRIZE 为 18 位。
- **路径 C 必须验证惰性计息**：warp 后 `liquidatableBalanceOf = 0`、poke 后 `> 0`。
- 路径 C 必须确认 `totalAssets() >= totalSupply()` 在 poke 后仍成立（收益入账不破坏零损失）。

执行记录（手工回归时填写）：

| 字段 | 内容 |
|------|------|
| 执行人 / 日期 | agent · 2026-11-29（P1-M0 真实测试网集成 · fork 预演） |
| 路径 | C fork-stata（Base Sepolia fork，chainId 保持 84532；真实 USDC / StataToken / Aave Pool） |
| fork 区块号（路径 C） | 65194593（fork anchor，RPC `https://base-sepolia-rpc.publicnode.com`） |
| 代码版本（commit） | f45e749（含 P1-0：`DRAW_PERIOD_OFFSET` env、VRF coordinator 地址修正、`deploy-testnet.sh` 转发 VRF_*） |
| foundry 版本 / 浏览器 | forge / cast 1.5.1-stable |
| 结果汇总 | VAULT 2/4 · DRAW 4/4 · INVARIANTS 2/3\* · LAZY 0/2（说明见下） |
| 失败用例与现象 | 🔴 **真实收益源取整导致零损失不变量瞬时破缺**（已知设计缺口，非本次改动引入）：无 buffer 时首笔存款后 `PrizeVault.totalAssets()=99,999,999 < totalSupply()=100,000,000`（差 1 单位），全额 `redeem` revert `ERC20: transfer amount exceeds balance`。根因：`convertToShares/Assets` 为恒等映射（`contracts/src/PrizeVault/PrizeVault.sol` L55-61），而真实 StataToken 存/取各向下取整 1 单位；`Invariants.t.sol` 用 `MockERC4626`（恒等、不取整）原未覆盖，现已由 `contracts/test/RoundingInvariants.t.sol` 用 `RoundingMockERC4626` 回归覆盖。**已验证缓解**：部署者向 vault 直接转账 2 USDC 做实 buffer（不 mint 份额）→ `totalAssets>=totalSupply` 恢复、被卡住的 100 USDC 全额赎回成功（`+100,000,000`）。现已自动化（`Deploy.s.sol` 部署末尾 `PRIZE_VAULT_BUFFER`，默认 5 USDC）并写入 `docs/architecture/deployment.md` runbook 步骤 6。本次未覆盖：清算 / 领奖 / 惰性计息（offset 首笔窗口在过去无中奖者，未 warp 收益）——留待真实链下一自然 draw 或独立回归。 |

### 7.1 Base 主网 fork 预演（2026-11-30）

在 Base 主网（chainId 8453）本地 fork 上做**零资金风险 dry-run**，验证测试网 fork 未能完全覆盖的四点，全部通过：

1. **配置自洽**：`StataToken.asset() == USDC_ADDRESS ==` 原生 USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`（测试网曾有桥接/原生 USDC 不匹配风险，主网无此问题）。
2. **取整 bug 主网复现**：存 100 USDC → `totalSupply=100,000,000`、`totalAssets=99,999,998`（**delta=2**，主网 StataToken 比测试网多取整 1 单位），全额 `redeem` revert `ERC20: transfer amount exceeds balance`；资金未损失（原子回滚，USER1 余额不变）。
3. **buffer 捐赠修复主网有效**：直接转 2 USDC 进 PrizeVault（普通 `transfer`，不调 `deposit`、不 mint 份额）→ `totalAssets=101,999,999 >= totalSupply`，全额赎回成功，本金 100 USDC 完整回收。
4. **开奖机制**：`requestDraw` → `pendingRequestId` 0→1；fork 上部署的 mock `VRFCoordinatorV2_5Mock.fulfillRandomWords` 后，同一笔交易回执含 RngRelay `DrawFulfilled(requestId=1,drawId=1)` + PrizePool `DrawAwarded(drawId=1)`，两事件 data 中随机数完全一致，`pendingRequestId` 归零、`nextDrawStart` 精确 +86400。

执行参数：收益源 `0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc`（Static Aave Base USDC），fork anchor block 64246422，RPC `https://base-mainnet.public.blastapi.io`（免费 archive RPC；drpc / pokt / publicnode 在存款路径的存储读突发下会 408 / 429 / 403，需 cache-warming 重试或换 archive 端点）。此为本地 dry-run，**未发生任何真实链上广播**；真实主网部署见 `docs/project-status.md` P3。

> 后续落地：第 3 点的 buffer 播种现已由 `Deploy.s.sol` 在部署末尾自动完成（`PRIZE_VAULT_BUFFER`，默认 5 USDC，仅非 mock 收益源），不再需要手动 `cast send transfer`；该不变量缺口也已由 `contracts/test/RoundingInvariants.t.sol` 用 `RoundingMockERC4626` 在 CI 回归覆盖。

### 7.2 路径 D：真实 Base Sepolia 部署与开奖（2026-12-02，P1 落地）

在 Base Sepolia（chainId 84532）真实链上完成 M0 合约部署，并触发真实 Chainlink VRF v2.5 回调开奖。对应 [project-status.md](../project-status.md) P1-1 / P1-2 / P1-3，关闭缺口 G3。

| 字段 | 内容 |
|------|------|
| 执行人 / 日期 | user · 2026-12-02（P1-M0 真实测试网集成 · Phase 2 真实广播） |
| 路径 | D 真实 Base Sepolia（chainId 84532；官方 VRF Coordinator v2.5 + native 支付） |
| 代码版本（commit） | `cc7993e`（0.4.6：`DRAW_PERIOD_OFFSET` 开关 + VRF coordinator 地址修正 + 部署脚本转发 `VRF_*` + `RoundingInvariants` 回归） |
| 收益源 / `YvType` | stata（StataToken `0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a`，asset==USDC） |
| 部署地址 | USDC `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f` · PrizeToken `0xE76019C7A9e10081f0b4E9069cCD6c76Df3b10Fe` · TwabController `0x9766dfA8bd7A0C8df6D43E9e2CFF46642DC2E2d9` · PrizePool `0xE298cbEF9a06C49d0d56b639D200F9457f604612` · RngRelay `0xe989F59B8884dE3E4D6D95121675074734Aa971e` · PrizeVault `0xfE07F79A8BB3881b9DC06Ae46b508624a31013EB` · LiquidationPair `0x8Cc88e85ca6196c6cef44C2Efa4298fb929B34d8` · VrfCoordinator `0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE` |
| VRF 配置 | coordinator `0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE`（链上有代码，官方有效）· keyHash `0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71`（30 gwei）· native payment（测试 ETH 注资）· `RngRelay.subId()` 与订阅一致，consumer 已注册 |
| 首笔开奖开关 | `DRAW_PERIOD_OFFSET` 设为 `now − 1day + δ` → 部署后 `nextDrawStart() <= now`，立即可请求开奖（首笔 TWAB 窗口在过去，仅验开奖机制，见下） |
| 接线校验（链上 `cast call`） | `PrizePool.drawManager() == RngRelay` ✓ · `RngRelay.keyHash()` 正确 ✓ · `RngRelay.pendingRequestId()` 回调后归零 `0` ✓ |
| 不变量抽检（链上） | 零损失 `totalAssets() >= totalSupply()`（0/0，部署后无存款，成立）✓ · 份额守恒 `TwabController.totalSupply() == PrizeVault.totalSupply()`（0/0）✓ |
| `requestDraw` tx | `0x233b825ebaf48c5331d5acc542f466679b188c1acb7027ba8e5046335bffaaf9`（block 66420236，status 0x1）→ receipt 含 RngRelay `DrawRequested(requestId=0xd937d19f62eea0343f9ee57f684cb33eba80ed89d9168474bd87da9971241c08)` |
| VRF 回调 tx | `0xf1ac165fb1d91144e09b9f24b6a2070132b1a1e748b57ca3f5c4f3cc9cf8661e`（block 66420245，status 0x1，gasUsed 223504）→ 同一 receipt 含：RngRelay `DrawFulfilled(requestId=0xd937…, drawId=1, randomNumber=0xf2be9c84518ad94c530164f7725acf16aee43d8af927a740415d7f3478eb5ad2)` + PrizePool `DrawAwarded(drawId=1, winningRandomNumber=0xf2be…, drawAmount=0)`；两事件随机数完全一致 |
| 结果汇总 | DEPLOY ✓ · WIRING ✓ · REQUEST ✓ · **真实 VRF 回调 ✓** · drawId 0→1 ✓ · 首笔 `drawAmount=0`（预期，窗口在过去无中奖者） |

> 说明：首笔 offset 开奖只验证**开奖机制**（`requestDraw` → 真实 VRF 回调 → `DrawFulfilled`/`DrawAwarded` + drawId 递增 + 在途清零），**不验证中奖/领奖**——首笔 TWAB 窗口 `[offset, offset+1day]` 在部署前，部署后新存款不在窗口内（见 [P1 计划 §1.2](../../.trae/documents/P1-testnet-integration_plan.md)）。中奖与领奖验证留待下一自然 draw（部署后 ~24h，窗口覆盖部署后存款）或独立 fork warp 回归；路径 C/A 已在 mock 上覆盖中奖/领奖全链路。

---

## 8. 常见问题

| 现象 | 原因 / 处理 |
|------|-------------|
| fork 起链后 `cast code <StataToken>` 返回 `0x` | fork 失败：`BASE_SEPOLIA_RPC_URL` 不可达或配额耗尽 → 检查 RPC、换 PublicNode 等公开端点 |
| `cast call $BASE_USDC "balanceOf(address)" $AAVE_POOL` 返回 0 | Aave Pool 当前无 USDC 存量 → 换一个 USDC 大户（区块浏览器查 top holders），或用 `anvil_setStorageAt` 回退（§5.3） |
| `anvil_impersonateAccount` 后 `transfer` 仍 revert | 若冒充的是合约，部分 ERC20 实现会校验 `msg.sender` 是否为合约本身——USDC（FiatToken）无此限制，应可直接转；若换其它代币失败，改用 `anvil_setStorageAt` |
| `cast send --from $AAVE_POOL --unlocked` 报 `Out of gas: gas required exceeds allowance: 0` | 被冒充的 `AAVE_POOL` 地址在 fork 上 ETH 余额为 0，`--unlocked` 只免签名不免 gas → 先 `cast rpc anvil_setBalance $AAVE_POOL $(cast to-hex $(cast to-wei 1 ether)) --rpc-url $RPC` 充 ETH（注意参数是十六进制，`0x1000000000000000000` ≈ 4722 ETH 非 1 ETH；见 §5.3 步骤 2a） |
| 路径 C 部署后 `YvType` 不是 `stata` | `USDC_ADDRESS` / `YIELD_VAULT_ADDRESS` 未透传到 `forge script` → 确认在运行 `pnpm deploy:testnet` 前已正确传参，或直接用 `forge script Deploy.s.sol` 显式传参 |
| 路径 C 部署报「必须设置 `VRF_SUB_ID`」或 revert `DeployVrfConfigRequired` | fork 保持 84532 → `Deploy.s.sol` 走非本地分支，要求 `VRF_COORDINATOR` / `VRF_KEY_HASH` / `VRF_SUB_ID` 齐全。按 §5.4 先在 fork 部署 `VRFCoordinatorV2_5Mock`、创建订阅取 `SUB_ID`，再把 `VRF_COORDINATOR=$VRF VRF_SUB_ID=$SUB_ID` 传给 `pnpm deploy:testnet` |
| 路径 C `requestDraw` 后 `pendingRequestId` 不归零 / 无回调 | fork 上真实 Coordinator 不会回调（无预言机监听）。确认 §5.4 已部署 mock，且 `eval "$(node scripts/sync-deployments.mjs show 84532 --shell)"` 后的 `$VRF`（等价 `node scripts/sync-deployments.mjs show 84532 --field vrfCoordinator`）就是该 mock 地址，再用 `cast send $VRF "fulfillRandomWords(uint256,address)" $REQ_ID $RNG_RELAY` 手动触发回调；若 `pendingRequestId` 仍不归零，检查是否已 `addConsumer` |
| 路径 C 前端显示「奖池未部署或地址未配置」 | 确认 fork 部署已生成 `packages/contracts/deployments/84532.local.json`（`node scripts/sync-deployments.mjs show 84532` 能列出 9 个地址；local 缺失时会回落到正式 84532.json 而非 fork 地址），且 `frontend/.env.local` 含 `NEXT_PUBLIC_CHAIN_ID=84532`，然后**重启 `pnpm frontend:dev`**（chainId 在启动时读取，热更新不生效）。fork 联调结束删除该 local 文件并重跑 `pnpm contracts:generate` 恢复真实测试网清单 |
| 路径 C `requestDraw` revert `RngRelayDrawNotReady` | 时间未到：`nextDrawStart() = 部署时间戳 + 1 天 × 期数` → 先 `evm_increaseTime` 再 `evm_mine` |
| 路径 C warp 后 `liquidatableBalanceOf` 仍为 0 | **Aave 惰性计息**：`liquidityIndex` 仅在储备状态变更时推进 → 先 poke（任意 Aave supply/withdraw 交易）再读取 |
| 路径 C poke 后 `liquidatableBalanceOf` 增长极小 | Aave 真实利率年化约 4–6%，30 天 1000 USDC 本金收益约 3–5 USDC，属正常；若需更大奖池可增大本金或 warp 更久 |
| 路径 C 前端连不上 / 读写到真实测试网数据 | wagmi `baseSepolia` 默认 RPC 不是本地 → 检查 §5.4.1 的 `chains.ts` 临时覆盖是否生效，`NEXT_PUBLIC_CHAIN_ID` 是否为 84532 |
| 路径 C 存款后 `totalAssets() < totalSupply()`，或全额 `redeem` revert `ERC20: transfer amount exceeds balance` | 真实收益源（StataToken）存/取向下取整约 1 单位，而 PrizeVault 的 `convertToShares/Assets` 是恒等映射 → 本金被低估、零损失不变量瞬时破缺。原 `Invariants.t.sol` 用 `MockERC4626`（不取整）未覆盖此场景，现已由 `contracts/test/RoundingInvariants.t.sol` 回归覆盖。处理：`Deploy.s.sol` 部署末尾已自动播种 buffer（`PRIZE_VAULT_BUFFER`，默认 5 USDC，直接转账不 mint 份额）；若设了 0 或 buffer 耗尽，手动向 PrizeVault **直接转账** 2–5 USDC 做实 buffer，再校验 `totalAssets() >= totalSupply()`。已在 fork 验证（2 USDC 即解开 100 USDC 全额赎回）。runbook 见 `docs/architecture/deployment.md` 步骤 6；根因/后续修复建议见上「失败用例与现象」。 |
| 重启 anvil 后钱包交易 pending / nonce 报错 | 链重置但 MetaMask 保留旧状态 → 钱包「设置 → 高级 → 清除活动账户数据」 |
| 前端 BigInt/构建类报错 | Next 16 下禁用 BigInt 字面量（`0n`），须用 `BigInt(...)`；属代码问题，出现即回归失败 |
| 交易 revert 但无明确错误信息 / 需要定位 gas 消耗 | 用 `cast tx <hash>` 看原始交易（from/to/value/data/gasLimit），`cast receipt <hash>` 看执行结果（`status`、`gasUsed`、`logs`、合约地址等）。bare revert（如除零、溢出）`cast receipt` 不会显示 reason，需用 `cast call --from <from> <to> <sig> <args>` 重放模拟以获取 revert data。gas 异常高说明在深层调用才失败（如 StataToken → Aave `supply` 内部）；gas 极低说明前置校验就失败（如授权不足）。结合 `cast run <hash>` 可重放整笔交易并打印每一步 opcode/trace，定位具体 revert 指令 |
