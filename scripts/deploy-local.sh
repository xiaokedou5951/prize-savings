#!/usr/bin/env bash
# 一键完成：向本地 anvil 部署 M0 合约 -> 从 broadcast 解析地址 -> 写 31337.local.json。
#
# 前置：pnpm chain 已在运行（http://127.0.0.1:8545，含 Multicall3 注入）。
#
# 行为：
#   - 每次运行都是一次全新部署，地址会全部更新（anvil 重启后必须重跑）。
#   - 地址写入 packages/contracts/deployments/31337.local.json（不入库），整套覆盖
#     正式 31337 清单；frontend/.env.local 只回填 chainId/RPC，保留 WalletConnect projectId。
#   - 本地 VRF 订阅（createSubscription/fund/addConsumer）由本脚本用 cast 完成，
#     因为 createSubscription 的返回值依赖 blockhash，forge script 在 broadcast
#     阶段无法可靠捕获，必须链上读取后再注入 RngRelay.setSubId。
#
# 可用环境变量覆盖默认值：
#   RPC_URL                 默认 http://127.0.0.1:8545
#   DEPLOYER_PRIVATE_KEY    默认 anvil 账户 #0
#   TWAB_MODE               simple（默认）| observation
set -euo pipefail

RPC_URL=${RPC_URL:-http://127.0.0.1:8545}
DEPLOYER_PRIVATE_KEY=${DEPLOYER_PRIVATE_KEY:-0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80}
DEPLOYER_ADDRESS=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
TWAB_MODE=${TWAB_MODE:-simple}
# 本地 VRF 订阅注资金额（ETH），需与 Deploy.s.sol 的 LOCAL_VRF_SUB_FUND 一致
LOCAL_VRF_SUB_FUND=${LOCAL_VRF_SUB_FUND:-10}

ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ENV_TEMPLATE="$ROOT_DIR/frontend/.env.example"
ENV_LOCAL="$ROOT_DIR/frontend/.env.local"

# 校验 RPC 可达
if ! cast chain-id --rpc-url "$RPC_URL" >/dev/null 2>&1; then
  echo "错误：无法连接 ${RPC_URL}，请先在另一个终端运行 pnpm chain" >&2
  exit 1
fi
if [ ! -f "$ENV_TEMPLATE" ]; then
  echo "错误：找不到模板 $ENV_TEMPLATE" >&2
  exit 1
fi

# 确保 block.number >= 1：VRFCoordinatorV2_5Mock.createSubscription 内部使用
# blockhash(block.number - 1)，块高为 0 时会算术下溢 panic。anvil 启始块高为 0。
if [ "$(cast block-number --rpc-url "$RPC_URL")" -lt 1 ]; then
  cast rpc anvil_mine 1 >/dev/null
fi

echo ">> 部署合约到 ${RPC_URL}（TWAB_MODE=${TWAB_MODE}）..."
DEPLOYER_PRIVATE_KEY="$DEPLOYER_PRIVATE_KEY" TWAB_MODE="$TWAB_MODE" \
  forge script contracts/script/Deploy.s.sol --root "$ROOT_DIR/contracts" \
    --rpc-url "$RPC_URL" --broadcast --skip-simulation

# 从 Foundry broadcast 结构化产物解析 9 个地址，写入 <chainId>.local.json 并触发 generate。
# 地址不再从 stdout grep，也不再写 frontend/.env.local。
DEPLOY_VARS=$(node "$ROOT_DIR/scripts/sync-deployments.mjs" ingest 31337 --local --shell) || {
  echo "错误：解析部署产物（broadcast/run-latest.json）失败" >&2
  exit 1
}
eval "$DEPLOY_VARS"

# --- 本地 VRF 订阅设置（必须用 cast 链上读取 createSubscription 返回值）---
echo ""
echo ">> 设置本地 VRF 订阅（createSubscription → fund → addConsumer → setSubId）..."

# 1) 创建订阅，从 SubscriptionCreated 事件的 indexed topic 捕获链上 subId。
#    cast send 默认不打印 return value，需用 --json 解析 logs[0].topics[1]。
SUB_ID=$(cast send --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" --json \
  "$VRF_COORDINATOR" "createSubscription()(uint256)" 2>/dev/null \
  | python3 -c "import sys,json; print(json.load(sys.stdin)['logs'][0]['topics'][1])")
if [ -z "$SUB_ID" ]; then
  echo "错误：createSubscription 未返回 subId" >&2
  exit 1
fi
echo "  subId            $SUB_ID"

# 2) 用原生代币注资订阅
cast send --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" \
  --value "${LOCAL_VRF_SUB_FUND}ether" \
  "$VRF_COORDINATOR" "fundSubscriptionWithNative(uint256)" "$SUB_ID" >/dev/null
echo "  funded           ${LOCAL_VRF_SUB_FUND} ETH"

# 3) 将 RngRelay 注册为订阅 consumer
cast send --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" \
  "$VRF_COORDINATOR" "addConsumer(uint256,address)" "$SUB_ID" "$RNG_RELAY" >/dev/null
echo "  consumer         $RNG_RELAY"

# 4) 将真实 subId 写入 RngRelay（部署时占位为 0）
cast send --rpc-url "$RPC_URL" --private-key "$DEPLOYER_PRIVATE_KEY" \
  "$RNG_RELAY" "setSubId(uint256)" "$SUB_ID" >/dev/null
echo "  setSubId         ok"

# 保留旧 .env.local 里的 WalletConnect projectId
EXISTING_PROJECT_ID=""
if [ -f "$ENV_LOCAL" ]; then
  EXISTING_PROJECT_ID=$(sed -n 's/^NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID=//p' "$ENV_LOCAL" | tail -n 1 || true)
fi

# 只回填 chainId / RPC，保留旧 WalletConnect projectId；合约地址由部署清单解析，不再写入 env。
cp "$ENV_TEMPLATE" "$ENV_LOCAL"
set_var() {
  local key=$1 value=$2
  sed -i '' "s|^${key}=.*|${key}=${value}|" "$ENV_LOCAL"
}
set_var NEXT_PUBLIC_CHAIN_ID 31337
set_var NEXT_PUBLIC_RPC_URL "$RPC_URL"
if [ -n "$EXISTING_PROJECT_ID" ]; then
  set_var NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID "$EXISTING_PROJECT_ID"
  echo ">> 已保留原有 WalletConnect projectId"
fi

echo ""
echo "✓ 部署完成，地址已写入 packages/contracts/deployments/31337.local.json"
echo "  USDC              $USDC"
echo "  PrizeToken        $PRIZE_TOKEN"
echo "  YieldVault        $YIELD_VAULT"
echo "  TwabController    $TWAB_CONTROLLER"
echo "  PrizePool         $PRIZE_POOL"
echo "  RngRelay          $RNG_RELAY"
echo "  VRF subId         $SUB_ID"
echo "  PrizeVault        $PRIZE_VAULT"
echo "  LiquidationPair   $LIQUIDATION_PAIR"
echo ""
echo "下一步：pnpm frontend:dev（地址经 getDeployment 解析，无需重启即可读取 local 清单）"
