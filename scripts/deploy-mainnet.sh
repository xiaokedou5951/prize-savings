#!/usr/bin/env bash
# Base 主网（chainId 8453）部署包装：主网资金安全门禁 + forge script [--broadcast] + 地址回填。
# 完整 runbook（前置 H1-H4、dry-run、广播、后验、SSOT/subgraph/keeper 上线、bug bounty）
# 见 docs/architecture/deployment.md「Base 主网部署步骤（runbook）」。
#
# 与 deploy-testnet.sh 的关键差异（主网不可逆、涉真实用户资金）：
#   1. 强制 RPC chainId == 8453，连错网络立即退出；
#   2. PRIZE_TOKEN_ADDRESS 必填——禁止主网部署可公开 mint 的 MockERC20 奖币（R11）；
#   3. VRF_COORDINATOR / VRF_KEY_HASH / VRF_SUB_ID 全部显式必填（不内置可能过期的默认值），
#      且 VRF_COORDINATOR / PRIZE_TOKEN / USDC / YIELD_VAULT 做 cast code 预检；
#   4. 禁止 DRAW_PERIOD_OFFSET（主网首笔开奖应在部署后约 24h 的自然窗口）；
#   5. USDC 与 StataToken 内置已主网 fork 验证的默认地址（允许 env 覆盖；配置 AAVE_POOL 时不默认 Stata）；
#   6. DRY_RUN=1 只模拟不广播、不写 frontend/.env.local。
#
# 必填（环境变量，不入库）：
#   BASE_RPC_URL             Base 主网 RPC（Alchemy / PublicNode / https://mainnet.base.org 等）
#   DEPLOYER_PRIVATE_KEY     部署者私钥（需持有 ETH gas + 至少 PRIZE_VAULT_BUFFER（默认 5 USDC）
#                            用于播种 rounding buffer；适配器回退路径另需 AAVE_ADAPTER_SEED USDC）
#   VRF_SUB_ID               Chainlink VRF v2.5 主网订阅 ID（vrf.chain.link 创建并以 ETH 注资）
#   VRF_COORDINATOR          VRF Coordinator v2.5 地址（广播前对照官方文档核验 + cast code 预检）
#   VRF_KEY_HASH             当前活跃 gas lane 的 key hash（先核验活跃档位，见 runbook H1）
#   PRIZE_TOKEN_ADDRESS      奖币合约（M1 推荐原生 USDC 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913）
#
# 可选：
#   DRY_RUN=1                零成本模拟（forge script 不带 --broadcast），不写 .env.local
#   USDC_ADDRESS             默认 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913（原生 USDC）
#   YIELD_VAULT_ADDRESS      默认 0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc（Static Aave USDC）
#   AAVE_POOL / AAVE_ATOKEN / AAVE_ADAPTER_SEED   自研适配器回退路径（配置 AAVE_POOL 时不默认 Stata）
#   TWAB_MODE                simple（默认）| observation
set -euo pipefail

: "${BASE_RPC_URL:?错误：必须设置 BASE_RPC_URL（Base 主网 RPC）}"
: "${DEPLOYER_PRIVATE_KEY:?错误：必须设置 DEPLOYER_PRIVATE_KEY}"
: "${VRF_SUB_ID:?错误：必须设置 VRF_SUB_ID（Chainlink VRF v2.5 主网订阅 ID）}"
: "${VRF_COORDINATOR:?错误：必须显式设置 VRF_COORDINATOR（对照官方文档核验，脚本不内置可能过期的默认值）}"
: "${VRF_KEY_HASH:?错误：必须显式设置 VRF_KEY_HASH（先核验当前活跃 gas lane，见 deployment.md H1）}"
: "${PRIZE_TOKEN_ADDRESS:?错误：主网必须显式设置 PRIZE_TOKEN_ADDRESS（禁止 MockERC20 奖币，R11；M1 推荐原生 USDC）}"

export VRF_SUB_ID VRF_COORDINATOR VRF_KEY_HASH PRIZE_TOKEN_ADDRESS
DRY_RUN="${DRY_RUN:-0}"

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OUT_FILE=$(mktemp -t prize-deploy-mainnet.XXXXXX)
trap 'rm -f "$OUT_FILE"' EXIT

# 门禁 1：RPC 可达且必须是 Base 主网（防止把主网脚本打到测试网/本地 RPC）。
CHAIN_ID=$(cast chain-id --rpc-url "$BASE_RPC_URL" 2>/dev/null || true)
if [ -z "$CHAIN_ID" ]; then
  echo "错误：无法连接 BASE_RPC_URL=${BASE_RPC_URL}" >&2
  exit 1
fi
if [ "$CHAIN_ID" != "8453" ]; then
  echo "错误：${BASE_RPC_URL} 的 chainId=${CHAIN_ID}，期望 8453（Base 主网）。拒绝在错误网络上部署。" >&2
  exit 1
fi

# 主网默认资产（2026-12 主网 fork 预演验证；允许 env 覆盖）。
export USDC_ADDRESS="${USDC_ADDRESS:-0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913}"
# 收益源：未显式配置 YIELD_VAULT_ADDRESS 且未走 AAVE 适配器回退时，默认 StataToken 主路径。
if [ -z "${YIELD_VAULT_ADDRESS:-}" ] && [ -z "${AAVE_POOL:-}" ]; then
  export YIELD_VAULT_ADDRESS="0x4EA71A20e655794051D1eE8b6e4A3269B13ccaCc"
fi

# 门禁 2：DRAW_PERIOD_OFFSET 主网禁用（设为过去时间会跳过自然 TWAB 窗口，仅测试网验机制用）。
if [ -n "${DRAW_PERIOD_OFFSET:-}" ]; then
  echo "错误：主网部署禁止设置 DRAW_PERIOD_OFFSET（当前值=${DRAW_PERIOD_OFFSET}）。" >&2
  echo "      主网首笔开奖应在部署后约 24h 的自然窗口；该变量仅限测试网。" >&2
  exit 1
fi

# 门禁 3：关键外部地址必须在目标链上有合约代码（防陈旧/错配地址，测试网曾踩 Coordinator 无代码坑）。
require_code() {
  local addr=$1 label=$2
  local code
  code=$(cast code "$addr" --rpc-url "$BASE_RPC_URL" 2>/dev/null || true)
  if [ -z "$code" ] || [ "$code" = "0x" ]; then
    echo "错误：${label} ${addr} 在 ${BASE_RPC_URL} 上无合约代码（地址错误/陈旧，或 RPC 异常）。" >&2
    exit 1
  fi
}
require_code "$VRF_COORDINATOR" "VRF_COORDINATOR"
require_code "$PRIZE_TOKEN_ADDRESS" "PRIZE_TOKEN_ADDRESS"
require_code "$USDC_ADDRESS" "USDC_ADDRESS"

# 门禁 4（H1）：VRF_KEY_HASH 必须是 Coordinator 上已注册的活跃 proving key lane。
# 无效/已下线 key hash 不会在 requestDraw 时被链上拒绝，但 oracle 永不 fulfill → 开奖永久停摆（R3）。
# 链上公开映射 s_provingKeys(bytes32) 返回 (bool exists, uint64 maxGasPriceWei)。
KEY_INFO=$(cast call "$VRF_COORDINATOR" "s_provingKeys(bytes32)(bool,uint64)" "$VRF_KEY_HASH" --rpc-url "$BASE_RPC_URL" 2>/dev/null || true)
if ! printf '%s\n' "$KEY_INFO" | head -n 1 | grep -qx "true"; then
  echo "错误：VRF_KEY_HASH=${VRF_KEY_HASH} 未在 Coordinator ${VRF_COORDINATOR} 注册为活跃 proving key。" >&2
  echo "      当前链上活跃 lane（s_provingKeyHashes 枚举）：" >&2
  idx=0
  while :; do
    h=$(cast call "$VRF_COORDINATOR" "s_provingKeyHashes(uint256)(bytes32)" "$idx" --rpc-url "$BASE_RPC_URL" 2>/dev/null || break)
    [ -z "$h" ] && break
    lane=$(cast call "$VRF_COORDINATOR" "s_provingKeys(bytes32)(bool,uint64)" "$h" --rpc-url "$BASE_RPC_URL" 2>/dev/null | sed -n '2p' || true)
    echo "        [$idx] $h  maxGasPriceWei=$lane" >&2
    idx=$((idx + 1))
  done
  echo "      并对照官方文档 Base Mainnet 段：https://docs.chain.link/vrf/v2-5/supported-networks" >&2
  exit 1
fi

# 收益源完整性：Stata 主路径或 Aave 适配器回退二选一，且 Stata 地址有代码。
if [ -n "${YIELD_VAULT_ADDRESS:-}" ]; then
  require_code "$YIELD_VAULT_ADDRESS" "YIELD_VAULT_ADDRESS"
elif [ -z "${AAVE_ATOKEN:-}" ]; then
  echo "错误：未配置收益源：设置 YIELD_VAULT_ADDRESS（Stata 主路径）或 AAVE_POOL+AAVE_ATOKEN（适配器回退）。" >&2
  exit 1
fi

# 转发可选的代币/收益源/VRF 调优配置（ambient env 已设置时透传给 forge 的 vm.envOr）。
for v in YIELD_VAULT_ADDRESS AAVE_POOL AAVE_ATOKEN AAVE_ADAPTER_SEED \
         PRIZE_VAULT_BUFFER VRF_REQUEST_CONFIRMATIONS VRF_CALLBACK_GAS_LIMIT; do
  [ -n "${!v:-}" ] && export "$v"
done

if [ "$DRY_RUN" = "1" ]; then
  echo ">> [DRY_RUN] 在 Base 主网 (chainId 8453) 模拟部署，不广播、不写 .env.local ..."
else
  echo ">> 部署合约到 Base 主网 (chainId 8453) [VRF_COORDINATOR=${VRF_COORDINATOR} PRIZE_TOKEN=${PRIZE_TOKEN_ADDRESS}]..."
fi

FORGE_ARGS=(script contracts/script/Deploy.s.sol --root "$ROOT_DIR/contracts" --rpc-url "$BASE_RPC_URL")
if [ "$DRY_RUN" != "1" ]; then
  FORGE_ARGS+=(--broadcast)
fi

DEPLOYER_PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" TWAB_MODE="${TWAB_MODE:-simple}" \
  forge "${FORGE_ARGS[@]}" 2>&1 | tee "$OUT_FILE"

# dry-run：模拟成功即结束（模拟输出中的地址不是真实部署，绝不回填）。
if [ "$DRY_RUN" = "1" ]; then
  echo ""
  echo "✓ DRY_RUN 模拟完成（未广播任何交易）。确认无 revert 后，去掉 DRY_RUN=1 执行真实广播。"
  exit 0
fi

# 从 Deploy.s.sol 的 console.log 输出中按标签提取地址（与 deploy-testnet.sh 同约定）
extract_address() {
  local label=$1
  grep "^[[:space:]]*${label}" "$OUT_FILE" | grep -Eo '0x[0-9a-fA-F]{40}' | head -n 1 || true
}

USDC=$(extract_address "USDC")
PRIZE_TOKEN=$(extract_address "PrizeToken")
YIELD_VAULT=$(extract_address "YieldVault")
TWAB_CONTROLLER=$(extract_address "Twab")
PRIZE_POOL=$(extract_address "PrizePool")
RNG_RELAY=$(extract_address "RngRelay")
PRIZE_VAULT=$(extract_address "PrizeVault")
LIQUIDATION_PAIR=$(extract_address "LiqPair")
YV_TYPE=$(sed -n 's/^[[:space:]]*YvType[[:space:]]*: *//p' "$OUT_FILE" | tail -n 1 || true)

# VRF Coordinator：取部署输出里实际使用的地址，缺省回落已校验的显式值。
VRF_COORDINATOR_DEPLOYED=$(extract_address "VrfCoord")
VRF_COORDINATOR="${VRF_COORDINATOR_DEPLOYED:-$VRF_COORDINATOR}"

MISSING=()
for pair in \
  "NEXT_PUBLIC_USDC=$USDC" \
  "NEXT_PUBLIC_PRIZE_TOKEN=$PRIZE_TOKEN" \
  "NEXT_PUBLIC_YIELD_VAULT=$YIELD_VAULT" \
  "NEXT_PUBLIC_TWAB_CONTROLLER=$TWAB_CONTROLLER" \
  "NEXT_PUBLIC_PRIZE_POOL=$PRIZE_POOL" \
  "NEXT_PUBLIC_RNG_RELAY=$RNG_RELAY" \
  "NEXT_PUBLIC_VRF_COORDINATOR=$VRF_COORDINATOR" \
  "NEXT_PUBLIC_PRIZE_VAULT=$PRIZE_VAULT" \
  "NEXT_PUBLIC_LIQUIDATION_PAIR=$LIQUIDATION_PAIR"; do
  val=${pair#*=}
  if [ -z "$val" ]; then
    MISSING+=("${pair%%=*}")
  fi
done
if [ ${#MISSING[@]} -ne 0 ]; then
  echo "错误：部署输出缺少地址：${MISSING[*]}" >&2
  exit 1
fi

# 自动回填 frontend/.env.local（与 deploy-testnet.sh 同逻辑），chainId 固定 8453。
ENV_TEMPLATE="$ROOT_DIR/frontend/.env.example"
ENV_LOCAL="$ROOT_DIR/frontend/.env.local"
if [ ! -f "$ENV_TEMPLATE" ]; then
  echo "警告：找不到 ${ENV_TEMPLATE}，跳过 .env.local 回填" >&2
else
  EXISTING_PROJECT_ID=""
  if [ -f "$ENV_LOCAL" ]; then
    EXISTING_PROJECT_ID=$(sed -n 's/^NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=//p' "$ENV_LOCAL" | tail -n 1 || true)
  fi
  cp "$ENV_TEMPLATE" "$ENV_LOCAL"
  set_var() {
    local key=$1 value=$2
    sed -i '' "s|^${key}=.*|${key}=${value}|" "$ENV_LOCAL"
  }
  set_var NEXT_PUBLIC_CHAIN_ID 8453
  set_var NEXT_PUBLIC_RPC_URL "$BASE_RPC_URL"
  set_var NEXT_PUBLIC_USDC "$USDC"
  set_var NEXT_PUBLIC_PRIZE_TOKEN "$PRIZE_TOKEN"
  set_var NEXT_PUBLIC_YIELD_VAULT "$YIELD_VAULT"
  set_var NEXT_PUBLIC_TWAB_CONTROLLER "$TWAB_CONTROLLER"
  set_var NEXT_PUBLIC_PRIZE_POOL "$PRIZE_POOL"
  set_var NEXT_PUBLIC_RNG_RELAY "$RNG_RELAY"
  set_var NEXT_PUBLIC_VRF_COORDINATOR "$VRF_COORDINATOR"
  set_var NEXT_PUBLIC_PRIZE_VAULT "$PRIZE_VAULT"
  set_var NEXT_PUBLIC_LIQUIDATION_PAIR "$LIQUIDATION_PAIR"
  if [ -n "$EXISTING_PROJECT_ID" ]; then
    set_var NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID "$EXISTING_PROJECT_ID"
  fi
  ENV_FILLED="（已自动回填 ${ENV_LOCAL}）"
fi

echo ""
echo "✓ 主网部署完成（YvType=${YV_TYPE:-unknown}）。地址："
echo "  USDC              $USDC"
echo "  PrizeToken        $PRIZE_TOKEN"
echo "  YieldVault        $YIELD_VAULT"
echo "  TwabController    $TWAB_CONTROLLER"
echo "  PrizePool         $PRIZE_POOL"
echo "  RngRelay          $RNG_RELAY"
echo "  VrfCoordinator    $VRF_COORDINATOR"
echo "  PrizeVault        $PRIZE_VAULT"
echo "  LiquidationPair   $LIQUIDATION_PAIR"
echo ""
echo "主网上线剩余步骤（顺序敏感，详见 docs/architecture/deployment.md runbook）："
echo "  1) ${ENV_FILLED:-手动把地址填入 frontend/.env.local 并设 NEXT_PUBLIC_CHAIN_ID=8453}"
echo "  2) 【必做】在 vrf.chain.link 把 RngRelay 加为主网订阅 consumer，否则 requestDraw revert InvalidConsumer"
echo "  3) 接线校验：cast call \$POOL drawManager()==RngRelay、cast call \$RNG_RELAY subId()==$VRF_SUB_ID、pendingRequestId()==0"
echo "  4) 小额冒烟：deposit -> redeem roundtrip，校验 totalAssets>=totalSupply 与份额守恒"
echo "  5) 回填 DEPLOYMENTS[8453]（packages/contracts/src/deployments.ts）与 subgraph/networks.json，部署主网 subgraph"
echo "  6) keeper 先 LIQUIDATION_DRY_RUN=true 验证，再上生产；主网清算钱包需自备 USDC 清算本金"
echo "  7) 首笔自然开奖在部署后约 24h（不可 warp）；用 cast tx <回调 hash> 验证 DrawFulfilled/DrawAwarded"
