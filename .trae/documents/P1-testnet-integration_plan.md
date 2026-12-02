# P1 · M0 集成落地——真实测试网跑通 实施计划（v2，已审查修订）

> 目标：按 [docs/project-status.md](../../docs/project-status.md) §7 的 P1 验收标准，在 Base Sepolia（chainId 84532）真实部署 M0 合约闭环，并验证真实 Chainlink VRF v2.5 开奖回调。
> 本计划不修改 `contracts/src/` 核心合约逻辑（TWAB/PrizeVault/PrizePool/清算 不变），仅修部署脚本/文档缺陷 + 加测试网调试开关 + 本地 fork 预演 + 交接真实广播。

## 0. 审查修订说明（v1 → v2）

v1 经自审 + 事实核查（[RngRelay.sol](../../contracts/src/RngRelay/RngRelay.sol)、[deploy-local.sh](../../scripts/deploy-local.sh)）后修订 12 项：

| # | 类型 | 修订 |
|---|------|------|
| 1 | 正确性 | 明确首笔"offset 立即开奖"的 TWAB 窗口在过去，首笔只验证开奖机制（事件 + drawId 递增），中奖/领奖需等下一自然 draw 或 fork warp |
| 2 | 精确性 | `_drawId` 为 internal 不可读，改为解析 `DrawFulfilled` 事件的 `drawId` 参数或观察 `nextDrawStart()` 位移 |
| 3 | 精确性 | fork 预演必须调 **mock coordinator** 的 `fulfillRandomWords(uint256,address)`，不能直调 RngRelay（`onlyCoordinator` 守卫） |
| 4 | 精确性 | `DrawFulfilled` 出现在 VRF **回调交易** receipt 中，不在 requestDraw 交易里 |
| 5 | 遗漏 | 真实广播前加 `forge script`（无 `--broadcast`）dry-run 模拟 |
| 6 | 已知坑 | 用 `cast tx <hash>` receipt 验证事件，避免公共 RPC `eth_getLogs` 区块范围限制 |
| 7 | 可执行性 | fork 预演给出部署 `VRFCoordinatorV2_5Mock` + 订阅设置的精确命令 |
| 8 | 遗漏 | P1-1 验收增加 `RngRelay.subId()` 正确性校验 |
| 9 | 遗漏 | 点明 `manual-e2e-v2.1.md` 路径 C 现状不传 `VRF_*` 会 revert，本次修复该文档回归 |
| 10 | 合规 | 不自动 commit/tag，只改文件；版本/commit 由用户决定（全局规则） |
| 11 | 健壮性 | 补 VRF 回调失败回退：`setCallbackGasLimit` + `resetPendingRequest` 安全阀 |
| 12 | 完备性 | 保留"不用 offset、等 24h 自然开奖"的备选命令路径 |

---

## 1. 仓库研究结论（关键发现）

### 1.1 阻塞性缺陷：Base Sepolia VRF Coordinator 地址陈旧（会导致 P1 直接失败）

`docs/architecture/deployment.md` 与 `scripts/deploy-testnet.sh` 记录的 VRF Coordinator 地址为：

```
0x5D292299385dDa5728b528490209481c887F517d
```

链上复核（PublicNode + sepolia.base.org 两个 RPC，各 3 次）：`cast code` 返回 `0x`、`cast balance` 返回 0 —— **该地址在 Base Sepolia 上无代码**。若照此部署，`RngRelay` 会指向空地址，`requestDraw()` 必失败。

已从 Chainlink 官方文档（`docs.chain.link/vrf/v2-5/supported-networks`，抓取 HTML 锚点 `base-sepolia-testnet` 行）取得**当前权威参数**，并在链上复核有效：

| 项 | 值 | 链上验证 |
|----|----|----------|
| VRF Coordinator v2.5 | `0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE` | `cast code` 有代码，余额 ~143 ETH（活跃） |
| 30 gwei Key Hash | `0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71` | — |
| LINK Token | `0xE4aB69C077896252FAFBD49EFD26B5D171A32410` | — |
| VRF Wrapper | `0x7a1BaC17Ccc5b313516C5E16fb24f7659aA5ebed` | — |
| Max Gas Limit / Min Confirmations | 2,500,000 / 0 | — |

> 背景：Chainlink VRF v2 将于 2026-11-30 关停（官方公告）；本项目用 v2.5，不受影响，但用户创建订阅时须在 vrf.chain.link 选 **v2.5**。`RngRelay` 构造时 `nativePayment: true`（[RngRelay.sol:62](../../contracts/src/RngRelay/RngRelay.sol#L62)），订阅用**测试 ETH** 注资，非 LINK。

### 1.2 首笔开奖时机约束与 offset 语义（重要）

`PrizePool.nextDrawStart() = drawPeriodOffset + (_drawId + 1) * drawPeriodSeconds`，`Deploy.s.sol` 部署时 `drawPeriodOffset = uint32(block.timestamp)`、`drawPeriodSeconds = 1 days`。真实链无法 `evm_increaseTime`，故**首笔开奖默认在部署后整 24 小时**。

新增可选 `DRAW_PERIOD_OFFSET` env（默认 `block.timestamp`，主网行为不变）。测试网设 `offset = now − 1day + δ` 时：
- `nextDrawStart() = offset + 1day ≈ now + δ` → 部署后立即可开奖；
- 但 draw 1 的 TWAB 窗口 = `[offset, offset+1day] = [now−1day, now]`，**部署后的新存款时间戳 > now，不在窗口内** → 首笔开奖 `totalTwab` 大概率为 0，无中奖者。

**结论**：offset 路径首笔只验证**开奖机制本身**（`requestDraw` → VRF 回调 → `DrawFulfilled`/`DrawAwarded` 事件 + `drawId` 0→1），**不验证中奖/领奖**。要验证中奖与领奖，需等下一自然 draw（部署后 ~24h，窗口覆盖部署后存款），或在 fork 上 warp。这是 PoolTogether 模型的固有特性，非缺陷。

### 1.3 部署脚本的 env 转发缺口 + 路径 C 文档回归

- `scripts/deploy-testnet.sh` 仅把 `DEPLOYER_PRIVATE_KEY` / `TWAB_MODE` 内联传给 forge，**未转发** `VRF_COORDINATOR` / `VRF_KEY_HASH` / `VRF_SUB_ID` / `USDC_ADDRESS` / `YIELD_VAULT_ADDRESS`，依赖 ambient 环境；且写 `frontend/.env.local` 时硬编码陈旧 `0x5D29…`。
- `docs/testing/manual-e2e-v2.1.md` 路径 C 的命令（§5.4）不传 `VRF_*`，而 `Deploy.s.sol` 在非本地分支要求 `VRF_COORDINATOR/KEY_HASH/SUB_ID` 否则 revert `DeployVrfConfigRequired`。这是 0.4.1 集成 VRF 后未同步的**文档回归**，本次一并修复。

### 1.4 其余已确认就绪项

- Base Sepolia 官方 USDC `0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f`、StataToken `0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a`、Aave Pool `0x8bAB6d1b75f19e9eD9fCe8b9BD338844fF79aE27` 链上均有代码；`StataToken.asset() == USDC` ✓；`StataToken.totalSupply() ≈ 3e12 > 0` ✓（无首充通胀攻击窗口）。
- `RngRelay` 事件：`DrawRequested(requestId)`（requestDraw 时）、`DrawFulfilled(requestId, drawId, randomNumber)` / `DrawFailed(requestId, randomNumber)`（VRF 回调时）、`DrawAwarded(drawId, ...)` 由 `PrizePool` 在回调交易内发出。`pendingRequestId`、`subId`、`keyHash`、`callbackGasLimit` 均公开可读。
- PublicNode Base Sepolia RPC 可达（偶有瞬时 TLS 抖动，需重试/备用 RPC）。
- 本地工具链 forge 1.5.1（与 CI 钉版一致）、cast、anvil、pnpm 10.33、node 22 可用；`git status` 干净。

---

## 2. 范围划分（依据用户决策）

| 阶段 | 执行方 | 说明 |
|------|--------|------|
| Phase 0 修缺陷（代码+文档） | 我 | 修陈旧 VRF 地址、加 offset 开关、修脚本 env 转发、修路径 C 文档回归 |
| Phase 1 本地 fork 预演（路径 C） | 我 | 无外部成本，证明非本地部署分支 + stata + VRF 回调路径无回归 |
| Phase 2 真实广播 + 开奖 | **用户** | 我提供精确命令/交接包（含 dry-run）；用户用自己的钱包 + VRF 订阅执行 |
| Phase 3 回填 SSOT + 文档收尾 | 我（拿到用户提供的真实地址/证据后） | P1-3 `DEPLOYMENTS[84532]`、执行记录、project-status 更新 |

---

## 3. 涉及文件与改动

| 文件 | 改动 |
|------|------|
| `contracts/script/Deploy.s.sol` | 新增可选 `DRAW_PERIOD_OFFSET` env（uint256，0=未设置→用 `block.timestamp`；非 0→收窄 uint32 传入 PrizePool）；**默认行为与主网完全不变** |
| `scripts/deploy-testnet.sh` | 默认 `VRF_COORDINATOR` → 正确地址；默认 `VRF_KEY_HASH` → 30 gwei；`VRF_SUB_ID` 必填校验；显式转发 `VRF_*`/`USDC_ADDRESS`/`YIELD_VAULT_ADDRESS`/`PRIZE_TOKEN_ADDRESS`/`DRAW_PERIOD_OFFSET` 给 forge；`.env.local` 写入正确 coordinator |
| `docs/architecture/deployment.md` | Base Sepolia 地址表更新 VRF Coordinator + 加 keyHash/LINK/Wrapper；runbook 补 `DRAW_PERIOD_OFFSET` 与正确 VRF 参数、dry-run 步骤、`subId`/`drawManager` 校验、receipt 验事件、回调失败回退；环境变量表加 `DRAW_PERIOD_OFFSET`；标注旧 `0x5D29…` 已失效；补 USDC 水龙头 |
| `docs/testing/manual-e2e-v2.1.md` | 修复路径 C 命令：补 `VRF_*`（修现状 revert 回归）、补 offset 用法、补 mock coordinator `fulfillRandomWords(uint256,address)` 调用；预演后填写 §7 执行记录表；新增「路径 D 真实测试网执行记录」空表（用户回填证据后补全） |
| `docs/project-status.md` | 全部完成后更新：P1-1/1-2/1-3 标 ✅、G3 关闭、硬证据补真实部署 tx、快照时间刷新（**不自动 commit/tag**，由用户决定） |
| `packages/contracts/src/deployments.ts` | Phase 3：用户提供真实地址后新增 `DEPLOYMENTS[84532]`（`vrfCoordinator` 填 `0x5C210eF4…`；**禁止预填占位假地址**） |

不改动：`contracts/src/**`（核心合约逻辑与 ABI 不变）、`subgraph/`、`keeper/`（属 P2）。

---

## 4. 实施步骤（依赖顺序）

### Phase 0 — 修复阻塞性缺陷

1. **`Deploy.s.sol` 加 `DRAW_PERIOD_OFFSET` 开关**
   - `uint256 rawOffset = vm.envOr("DRAW_PERIOD_OFFSET", uint256(0));`
   - `uint32 periodOffset = rawOffset != 0 ? uint32(rawOffset) : uint32(block.timestamp);`
   - 仅影响传给 `PrizePool` 构造器的 `drawPeriodOffset_`；env 未设时与当前逐字节一致。
   - 0 作哨兵：unix epoch 时间戳远大于 0，不会误触发。

2. **`deploy-testnet.sh` 修 VRF 地址与 env 转发**
   - `VRF_COORDINATOR` 默认 `0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE`（env 可覆盖）。
   - `VRF_KEY_HASH` 默认 `0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71`（env 可覆盖）。
   - `: "${VRF_SUB_ID:?错误：必须设置 VRF_SUB_ID（Chainlink 订阅 ID）}"`。
   - forge 调用前 `export` 上述全部 + `USDC_ADDRESS`/`YIELD_VAULT_ADDRESS`/`PRIZE_TOKEN_ADDRESS`/`DRAW_PERIOD_OFFSET`（有值才传），确保 `vm.envOr` 能读到。
   - `.env.local` 回填的 `NEXT_PUBLIC_VRF_COORDINATOR` 用脚本解析后的正确地址。

3. **`deployment.md` + `manual-e2e-v2.1.md` 文档对齐**（改动项见 §3）。

4. **Phase 0 回归验证**：
   - `forge build --root contracts` 通过；
   - `forge fmt --root contracts --check` 通过；
   - `forge test --root contracts` 仍 58 passed / 1 skipped（脚本改动不触及 src）；
   - `pnpm contracts:abis` 后 `git diff --exit-code` 无变化（确认改脚本不污染 ABI 生成物，CI 防回归）；
   - `pnpm deploy:local` 在本地 anvil 仍成功（确认 offset 默认值不破坏本地路径），或至少 `forge script Deploy.s.sol --rpc-url local` 模拟通过；
   - `pnpm frontend:build` 通过。

### Phase 1 — 本地 fork 预演（路径 C，无外部成本）

5. **起 fork 链**（终端 1，常驻）：
   ```bash
   export BASE_SEPOLIA_RPC_URL=https://base-sepolia-rpc.publicnode.com
   bash scripts/start-anvil.sh --fork-url "$BASE_SEPOLIA_RPC_URL"
   # 校验：cast chain-id = 84532；cast code 0xf430cb... 非 0x
   ```

6. **取测试 USDC**（按 `manual-e2e-v2.1.md §5.3`）：`anvil_impersonateAccount` Aave Pool，先 `anvil_setBalance` 充 gas，给部署者(PK0)/用户(PK1) 各转 ≥1000 USDC，校验余额。

7. **部署 VRF mock 到 fork 并建订阅**（终端 2）：
   ```bash
   export RPC=http://127.0.0.1:8545
   export PK0=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
   # 部署 mock（构造参数同 Deploy.s.sol 本地：baseFee=0, gasPrice=1e9, weiPerUnitLink=1e18）
   forge create @chainlink/contracts/src/v0.8/vrf/mocks/VRFCoordinatorV2_5Mock.sol:VRFCoordinatorV2_5Mock \
     --root contracts --rpc-url $RPC --private-key $PK0 \
     --constructor-args 0 1000000000 1000000000000000000
   # 记下 MOCK_COORD 地址；然后复用 deploy-local.sh 的订阅设置命令：
   #   createSubscription → 从 SubscriptionCreated 事件 topic 取 SUB_ID
   #   fundSubscriptionWithNative (--value 10ether)
   #   addConsumer 先占位（RngRelay 尚未部署，待步骤 8 后再 add）
   ```
   > 注：`addConsumer` 需在 RngRelay 部署后执行（步骤 8 之后），顺序为 create→fund→（部署 RngRelay）→addConsumer→setSubId。

8. **fork 部署**（offset 设为过去，使首笔立即可开奖）：
   ```bash
   NOW=$(date +%s)
   BASE_SEPOLIA_RPC_URL=$RPC \
   DEPLOYER_PRIVATE_KEY=$PK0 \
   USDC_ADDRESS=0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f \
   YIELD_VAULT_ADDRESS=0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a \
   VRF_COORDINATOR=$MOCK_COORD \
   VRF_KEY_HASH=0x0000000000000000000000000000000000000000000000000000000000000001 \
   VRF_SUB_ID=$SUB_ID \
   DRAW_PERIOD_OFFSET=$((NOW - 86400 + 5)) \
     pnpm deploy:testnet
   # 部署后补：addConsumer(SUB_ID, RNG_RELAY)（mock 上无权限校验，PK0 可直接调）
   cast send --rpc-url $RPC --private-key $PK0 $MOCK_COORD "addConsumer(uint256,address)" $SUB_ID $RNG_RELAY
   # RngRelay 部署时 subId 已由 env 注入，无需 setSubId（与本地路径不同）
   ```
   校验：输出 `YvType : stata`、8 地址非空、`frontend/.env.local` 的 `NEXT_PUBLIC_CHAIN_ID=84532` 且 9 地址非空。

9. **fork 冒烟 + 开奖闭环**（对应 P1-1/P1-2 链上断言）：
   ```bash
   # 接线与配置校验
   cast call $POOL "drawManager()(address)" --rpc-url $RPC     # == $RNG_RELAY
   cast call $RNG_RELAY "subId()(uint256)" --rpc-url $RPC       # == $SUB_ID
   cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $RPC   # == 0
   # 不变量
   cast call $VAULT "totalAssets()(uint256)" --rpc-url $RPC     # >= totalSupply
   cast call $VAULT "totalSupply()(uint256)" --rpc-url $RPC
   cast call $TWAB "totalSupply()(uint256)" --rpc-url $RPC      # == PrizeVault.totalSupply
   # deposit → redeem roundtrip（PK1）
   cast send $USDC "approve(address,uint256)" $VAULT 1000000000 --rpc-url $RPC --private-key $PK1
   cast send $VAULT "deposit(uint256,address)" 1000000000 $USER1 --rpc-url $RPC --private-key $PK1
   cast send $VAULT "redeem(uint256,address,address)" 500000000 $USER1 $USER1 --rpc-url $RPC --private-key $PK1
   # 开奖：offset 生效 → nextDrawStart <= now
   cast call $POOL "nextDrawStart()(uint32)" --rpc-url $RPC     # <= now
   REQ_TX=$(cast send $RNG_RELAY "requestDraw()" --rpc-url $RPC --private-key $PK0 | grep -o '0x[0-9a-f]\{64\}' | head -1)
   cast tx $REQ_TX --rpc-url $RPC | grep -A2 DrawRequested      # requestDraw 交易含 DrawRequested
   REQ_ID=$(cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $RPC)
   # mock 回调：调 mock coordinator 的 fulfillRandomWords(requestId, consumer)
   FULFILL_TX=$(cast send $MOCK_COORD "fulfillRandomWords(uint256,address)" $REQ_ID $RNG_RELAY --rpc-url $RPC --private-key $PK0 | grep -o '0x[0-9a-f]\{64\}' | head -1)
   cast tx $FULFILL_TX --rpc-url $RPC | grep -E 'DrawFulfilled|DrawAwarded'   # 回调交易含 DrawFulfilled + DrawAwarded
   cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $RPC   # == 0（回调已清零）
   cast call $POOL "nextDrawStart()(uint32)" --rpc-url $RPC     # 较开奖前前移 1 day（drawId 已递增）
   ```
   > 说明：首笔 draw 的 TWAB 窗口在过去（见 §1.2），`getClaimableAmount` 大概率返回 0，**不验证中奖/领奖**；仅验证开奖机制。中奖验证在路径 A（mock，可 warp）已覆盖，真实链中奖留待下一自然 draw。

10. **填写预演记录**：把路径 C 结果写入 `manual-e2e-v2.1.md §7` 执行记录表。

### Phase 2 — 真实广播交接包（用户执行）

11. **前置（用户自备）**：
    - 部署钱包：Base Sepolia 测试 ETH（gas）+ 测试 USDC（冒烟用，水龙头：https://faucet.circle.com/ 或 faucets.chain.link）。
    - 在 [vrf.chain.link](https://vrf.chain.link) 创建 **v2.5** 订阅 → 选 Base Sepolia → 注资测试 ETH（≥0.1 ETH，native payment）→ 记下 `subId`，确认订阅状态 Active。
    - Base Sepolia RPC（PublicNode `https://base-sepolia-rpc.publicnode.com` 或自备 Alchemy）。

12. **dry-run 模拟（不广播，必做）**：
    ```bash
    BASE_SEPOLIA_RPC_URL=$RPC DEPLOYER_PRIVATE_KEY=$PK \
    USDC_ADDRESS=0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f \
    YIELD_VAULT_ADDRESS=0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a \
    VRF_COORDINATOR=0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE \
    VRF_KEY_HASH=0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71 \
    VRF_SUB_ID=$SUB_ID DRAW_PERIOD_OFFSET=$(( $(date +%s) - 86400 + 5 )) \
      forge script contracts/script/Deploy.s.sol --root contracts --rpc-url $BASE_SEPOLIA_RPC_URL
    # 无 --broadcast：模拟成功（不 revert）才进下一步
    ```

13. **真实广播**：上条命令加 `--broadcast`（可选 `--skip-simulation` 省时间，但建议首次保留模拟）。记录输出的 8 地址。

14. **部署后校验（对应 P1-1 验收）**：
    ```bash
    cast call $POOL "drawManager()(address)" --rpc-url $RPC          # == $RNG_RELAY
    cast call $RNG_RELAY "subId()(uint256)" --rpc-url $RPC           # == $SUB_ID
    cast call $VAULT "totalAssets()(uint256)" --rpc-url $RPC         # >= totalSupply
    # 小额 deposit → redeem roundtrip
    ```
    - **VRF consumer 注册**（必做，否则 requestDraw revert InvalidConsumer）：若部署者即订阅 owner：`cast send --rpc-url $RPC --private-key $PK $VRF_COORD "addConsumer(uint256,address)" $SUB_ID $RNG_RELAY`；否则在 vrf.chain.link 订阅页把 RngRelay 加为 consumer。

15. **真实 VRF 开奖验证（对应 P1-2 验收）**：
    - offset 路径：部署后 `nextDrawStart() <= now`，立即可请求：
      ```bash
      REQ_TX=$(cast send $RNG_RELAY "requestDraw()" --rpc-url $RPC --private-key $PK | ...)
      # pendingRequestId 非零期间勿重复请求（RngRelayRequestInFlight）
      # 等 ~1-2 分钟（3 确认 + Chainlink 处理），轮询 pendingRequestId 归零
      cast call $RNG_RELAY "pendingRequestId()(uint256)" --rpc-url $RPC   # 0 表示回调完成
      # 从回调交易 receipt 验证事件（用 bscscan/base scan 找 fulfillment tx，或 cast tx <hash>）
      cast tx <fulfill_tx_hash> --rpc-url $RPC | grep -E 'DrawFulfilled|DrawAwarded'
      ```
    - 备选（不用 offset，等自然 24h）：`NEXT=$(cast call $POOL "nextDrawStart()(uint32)" --rpc-url $RPC)`，到点后再 requestDraw；可用定时任务/sleep 到该时间戳。
    - **失败回退**：若 `pendingRequestId` 长时间不归零（回调丢失/OOG）：owner 调 `setCallbackGasLimit` 提高 gas（如 1_000_000）→ `resetPendingRequest` 清零在途 → 重新 `requestDraw`。

16. **回传证据给我**：8 个部署地址 + `requestDraw` tx hash + 回调 tx hash（含 `DrawFulfilled`/`DrawAwarded` 证明）→ 进入 Phase 3。

### Phase 3 — 回填 SSOT + 文档收尾（拿到真实地址/证据后）

17. **P1-3 回填 `DEPLOYMENTS[84532]`**（`packages/contracts/src/deployments.ts`）：用真实地址填入 9 个字段，其中 `vrfCoordinator` = `0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE`；**不填占位假地址**。`pnpm frontend:build` 验证 SSOT 解析通过；`pnpm contracts:abis` 无 diff。

18. **执行记录**：在 `manual-e2e-v2.1.md` 填写「路径 D 真实测试网」执行记录（执行人/日期、commit、tx hash、事件证据、结果汇总）。

19. **更新 `project-status.md`**：P1-1/1-2/1-3 标 ✅；G3 关闭；§2.2 硬证据补真实部署；快照时间刷新。**不自动 git commit/tag**——提交由用户决定。

---

## 5. 验证清单

- [ ] `forge build` / `forge fmt --check` 通过
- [ ] `forge test` 仍 58 passed / 1 skipped
- [ ] `pnpm contracts:abis` 无 diff（CI ABI 防回归）
- [ ] `pnpm deploy:local` 本地路径无回归（offset 默认值）
- [ ] `pnpm frontend:build` 通过（Phase 0 与 Phase 3 各一次）
- [ ] 本地 fork 预演：`YvType: stata`、drawManager/subId 接线正确、零损失/份额守恒、deposit→redeem、offset 生效、mock 回调触发 `DrawFulfilled`+`DrawAwarded` 且 drawId 递增
- [ ] 用户真实广播：dry-run 模拟成功 → 广播 → 校验通过 → 真实 VRF 回调事件证据回传 → Phase 3 完成

---

## 6. 风险与缓解

| 风险 | 缓解 |
|------|------|
| 真实 VRF 回调本会话无法闭环（用户执行广播） | fork 预演用 mock 覆盖 VRF→awardDraw 全路径；交接包给 dry-run + receipt 验事件的精确命令；用户回填证据后补全记录与 SSOT |
| 首笔 offset 开奖无中奖者（窗口在过去） | §1.2 已说明：首笔仅验开奖机制；中奖/领奖留待下一自然 draw 或 fork warp，不属 P1-2 验收范围 |
| `DRAW_PERIOD_OFFSET` 误用于主网 | 仅测试网 runbook 显式设置；默认 = `block.timestamp`，主网不变；`deployment.md` 标注主网勿设 |
| 公共 RPC `eth_getLogs` 区块范围限制 | 用 `cast tx <hash>` receipt 验证事件，不用开放式 `cast logs`；提供备用 RPC |
| VRF 回调 OOG / 丢失 | §4.15 失败回退：`setCallbackGasLimit` + `resetPendingRequest` + 重请求 |
| 预填假地址污染 SSOT | `DEPLOYMENTS[84532]` 仅在拿到真实地址后填写；不新增占位条目 |
| VRF v2 关停（2026-11-30）混淆 v2.5 | 已确认用 v2.5 coordinator；交接包提醒订阅选 v2.5 |
| offset uint32 溢出 | 当前时间戳 ~1.7e9，远小于 uint32 上限（2106 年才溢出）；env 十进制传入 |
| 自动 commit 违规 | 全程只改文件，不 `git commit`/`git tag`，提交由用户决定 |
