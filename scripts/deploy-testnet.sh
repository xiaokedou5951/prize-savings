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

# 本地 fork 保护：RPC 指向 loopback（如 manual-e2e-v2.1 路径 C 的 127.0.0.1 fork）时，
# 默认写入 gitignored 的 84532.local.json 整套覆盖，避免 fork 临时地址覆盖已入库的真实
# 84532.json。可用 LOCAL_OVERRIDE=1/0 显式强制（1=local 覆盖，0=正式清单）。
case "$BASE_SEPOLIA_RPC_URL" in
  http://127.0.0.1:*|http://localhost:*|http://[::1]:*|https://127.0.0.1:*|https://localhost:*)
    IS_LOOPBACK=1 ;;
  *)
    IS_LOOPBACK=0 ;;
esac
LOCAL_OVERRIDE="${LOCAL_OVERRIDE:-$IS_LOOPBACK}"
INGEST_FLAGS=(--shell)
MANIFEST_BASENAME="84532.json"
if [ "$LOCAL_OVERRIDE" = "1" ]; then
  INGEST_FLAGS+=(--local)
  MANIFEST_BASENAME="84532.local.json"
fi

echo ">> 部署合约到 Base Sepolia (chainId 84532) [VRF_COORDINATOR=${VRF_COORDINATOR}]..."
DEPLOYER_PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" TWAB_MODE="${TWAB_MODE:-simple}" \
  forge script contracts/script/Deploy.s.sol --root "$ROOT_DIR/contracts" \
    --rpc-url "$BASE_SEPOLIA_RPC_URL" --broadcast 2>&1 | tee "$OUT_FILE"

# 从 Foundry broadcast 结构化产物解析 9 个地址，写入部署清单并触发 generate。
DEPLOY_VARS=$(node "$ROOT_DIR/scripts/sync-deployments.mjs" ingest 84532 "${INGEST_FLAGS[@]}") || {
  echo "错误：解析部署产物（broadcast/run-latest.json）失败" >&2
  exit 1
}
eval "$DEPLOY_VARS"

# YvType 仅用于日志展示，仍从部署 stdout 提取（非地址）。
YV_TYPE=$(sed -n 's/^[[:space:]]*YvType[[:space:]]*: *//p' "$OUT_FILE" | tail -n 1 || true)

# 自动回填 frontend/.env.local（与 deploy-local.sh 同逻辑），
# 只回填 chainId / RPC，保留旧 WalletConnect projectId；合约地址已写入部署清单，不再写 env。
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
  if [ -n "$EXISTING_PROJECT_ID" ]; then
    set_var NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID "$EXISTING_PROJECT_ID"
  fi
  ENV_FILLED="（已回填 ${ENV_LOCAL} 的 chainId/RPC）"
fi

echo ""
echo "✓ 部署完成（YvType=${YV_TYPE:-unknown}），地址已写入 packages/contracts/deployments/${MANIFEST_BASENAME}"
if [ "$LOCAL_OVERRIDE" = "1" ]; then
  echo "  注意：当前为 local 整套覆盖（gitignored）；fork 联调结束后删除该文件并重跑 pnpm contracts:generate 即恢复正式 84532.json"
fi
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
echo "  1) ${ENV_FILLED:-手动把 frontend/.env.local 设 NEXT_PUBLIC_CHAIN_ID=84532}"
echo "  2) 【必做】在 vrf.chain.link 把 RngRelay 加为订阅 consumer（或订阅 owner 调 addConsumer），"
echo "     否则 requestDraw 会 revert InvalidConsumer"
echo "  3) 校验接线：cast call \$POOL drawManager()==RngRelay、cast call \$RNG_RELAY subId()==$VRF_SUB_ID"
echo "  4) 小额冒烟：deposit -> redeem roundtrip（详见 docs/architecture/deployment.md）"
echo "  5) 开奖：设了 DRAW_PERIOD_OFFSET 时部署后即可 requestDraw，否则等 nextDrawStart（~24h）；"
echo "     用 cast tx <回调交易> 验证 DrawFulfilled/DrawAwarded 事件"
