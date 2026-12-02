#!/usr/bin/env bash
# Base Sepolia 测试网部署包装：读取环境变量 -> forge script --broadcast -> 打印地址供回填。
# 完整 runbook（测试 USDC 获取、地址回填、冒烟验证）见 docs/architecture/deployment.md。
#
# 必填（环境变量，不入库）：
#   BASE_SEPOLIA_RPC_URL    Base Sepolia RPC（Alchemy / PublicNode 等）
#   DEPLOYER_PRIVATE_KEY    部署者私钥（需持有 ETH 支付 gas；stata/适配器路径均需持有
#                           至少 PRIZE_VAULT_BUFFER（默认 5 USDC）用于播种 rounding buffer，
#                           适配器回退路径还需持有 AAVE_ADAPTER_SEED 金额的 USDC）
#
# 可选（默认值见 docs/architecture/deployment.md 的 Aave 地址表）：
#   USDC_ADDRESS             测试 USDC
#   YIELD_VAULT_ADDRESS     USDC StataToken（主路径）
#   AAVE_POOL / AAVE_ATOKEN / AAVE_ADAPTER_SEED   自研适配器回退路径（无 stata 市场时）
#   PRIZE_TOKEN_ADDRESS     奖币（未设置则部署 MockERC20，仅限测试网联调）
#   TWAB_MODE               simple（默认）| observation
set -euo pipefail

: "${BASE_SEPOLIA_RPC_URL:?错误：必须设置 BASE_SEPOLIA_RPC_URL}"
: "${DEPLOYER_PRIVATE_KEY:?错误：必须设置 DEPLOYER_PRIVATE_KEY}"

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
OUT_FILE=$(mktemp -t prize-deploy-testnet.XXXXXX)
trap 'rm -f "$OUT_FILE"' EXIT

if ! cast chain-id --rpc-url "$BASE_SEPOLIA_RPC_URL" >/dev/null 2>&1; then
  echo "错误：无法连接 ${BASE_SEPOLIA_RPC_URL}" >&2
  exit 1
fi

# 非 31337 链上 Deploy.s.sol 拒绝 mock 收益源：至少要配置一条真实收益源路径
if [ -z "${YIELD_VAULT_ADDRESS:-}" ] && [ -z "${AAVE_POOL:-}" ]; then
  echo "错误：未设置 YIELD_VAULT_ADDRESS（stata 主路径）或 AAVE_POOL+AAVE_ATOKEN（回退路径），" >&2
  echo "      非 31337 链上 Deploy.s.sol 会拒绝 mock 收益源并 revert。默认地址见 docs/architecture/deployment.md。" >&2
  exit 1
fi

# VRF v2.5 配置（Chainlink 官方 Base Sepolia 参数，2026-11 链上核验有效）。
# 用户可覆盖；VRF_SUB_ID 为用户专属订阅 ID，必须显式提供。
# 注意：旧地址 0x5D292299385dDa5728b528490209481c887F517d 已在链上失效（无代码），勿用。
export VRF_COORDINATOR="${VRF_COORDINATOR:-0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE}"
export VRF_KEY_HASH="${VRF_KEY_HASH:-0x9e1344a1247c8a1785d0a4681a27152bffdb43666ae5bf7d14d24a5efd44bf71}"
: "${VRF_SUB_ID:?错误：必须设置 VRF_SUB_ID（Chainlink v2.5 订阅 ID，在 vrf.chain.link 创建并注资测试 ETH）}"
export VRF_SUB_ID

# 可选：覆盖奖池 periodOffset（测试网设为过去时间，首笔 draw 部署后立即可开奖）。
# 未设置时 Deploy.s.sol 回落 block.timestamp（主网/本地默认行为，勿改）。
[ -n "${DRAW_PERIOD_OFFSET:-}" ] && export DRAW_PERIOD_OFFSET
# 转发可选的代币/收益源/VRF 调优配置（ambient env 已设置时透传给 forge 的 vm.envOr）。
for v in USDC_ADDRESS PRIZE_TOKEN_ADDRESS YIELD_VAULT_ADDRESS AAVE_POOL AAVE_ATOKEN AAVE_ADAPTER_SEED \
         PRIZE_VAULT_BUFFER VRF_REQUEST_CONFIRMATIONS VRF_CALLBACK_GAS_LIMIT; do
  [ -n "${!v:-}" ] && export "$v"
done

echo ">> 部署合约到 Base Sepolia (chainId 84532) [VRF_COORDINATOR=${VRF_COORDINATOR}]..."
DEPLOYER_PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" TWAB_MODE="${TWAB_MODE:-simple}" \
  forge script contracts/script/Deploy.s.sol --root "$ROOT_DIR/contracts" \
    --rpc-url "$BASE_SEPOLIA_RPC_URL" --broadcast 2>&1 | tee "$OUT_FILE"

# 从 Deploy.s.sol 的 console.log 输出中按标签提取地址（与 deploy-local.sh 同约定）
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

# VRF Coordinator：取部署输出里实际使用的地址（非本地链即上方 VRF_COORDINATOR 的值），
# 缺省回落已 export 的默认/覆盖值。不再硬编码，避免地址漂移。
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

# 自动回填 frontend/.env.local（与 deploy-local.sh 同逻辑），
# getDeployment 对 84532 完全由 NEXT_PUBLIC_* env 解析，无需改 deployments.ts。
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
  set_var NEXT_PUBLIC_CHAIN_ID 84532
  set_var NEXT_PUBLIC_RPC_URL "$BASE_SEPOLIA_RPC_URL"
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
echo "✓ 部署完成（YvType=${YV_TYPE:-unknown}）。地址："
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
echo "下一步："
echo "  1) ${ENV_FILLED:-手动把地址填入 frontend/.env.local 并设 NEXT_PUBLIC_CHAIN_ID=84532}"
echo "  2) 【必做】在 vrf.chain.link 把 RngRelay 加为订阅 consumer（或订阅 owner 调 addConsumer），"
echo "     否则 requestDraw 会 revert InvalidConsumer"
echo "  3) 校验接线：cast call \$POOL drawManager()==RngRelay、cast call \$RNG_RELAY subId()==$VRF_SUB_ID"
echo "  4) 小额冒烟：deposit -> redeem roundtrip（详见 docs/architecture/deployment.md）"
echo "  5) 开奖：设了 DRAW_PERIOD_OFFSET 时部署后即可 requestDraw，否则等 nextDrawStart（~24h）；"
echo "     用 cast tx <回调交易> 验证 DrawFulfilled/DrawAwarded 事件"
