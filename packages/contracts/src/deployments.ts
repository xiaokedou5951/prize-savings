export interface Deployment {
  chainId: number;
  usdc: `0x${string}`;
  prizeToken: `0x${string}`;
  yieldVault: `0x${string}`;
  twabController: `0x${string}`;
  prizePool: `0x${string}`;
  rngRelay: `0x${string}`;
  vrfCoordinator: `0x${string}`;
  prizeVault: `0x${string}`;
  liquidationPair: `0x${string}`;
  /** 该链 subgraph 查询端点（可选，前端历史开奖/领取数据用）。 */
  subgraphUrl?: string;
}

/**
 * 各链部署地址（SSOT）。
 *
 * 31337（anvil）：Deploy.s.sol 由 anvil 默认账户 0xf39F…2266 按固定顺序 CREATE
 * 部署，nonce 0–8 决定地址，每次全新 anvil 上地址都相同：
 *   nonce 0 USDC / 1 PRIZE / 2 MockYieldVault / 3 TwabController /
 *   4 PrizePool / 5 VRFCoordinatorV2_5Mock / 6 RngRelay /
 *   7 PrizeVault / 8 LiquidationPair
 *
 * 未在 map 中登记的链完全由 NEXT_PUBLIC_* 环境变量提供地址。env 用静态
 * 字面量访问（process.env.NEXT_PUBLIC_FOO），Next.js 可在浏览器端内联；
 * 动态 process.env[key] 不会被内联。
 *
 * 84532（Base Sepolia）已于 2026-12-02 真实部署并回填（P1-3），见下方。
 */
export const DEPLOYMENTS: Record<number, Deployment> = {
  31337: {
    chainId: 31337,
    usdc: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
    prizeToken: "0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
    yieldVault: "0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0",
    twabController: "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9",
    prizePool: "0xDc64a140Aa3E981100a9becA4E685f962f0cF6C9",
    rngRelay: "0x0165878A594ca255338adfa4d48449f69242Eb8F",
    vrfCoordinator: "0x5FC8d32690cc91D4c39d9d3abcBD16989F875707",
    prizeVault: "0x2279B7A0a67DB372996a5FaB50D91eAA73d2eBe6",
    liquidationPair: "0x8A791620dd6260079BF849Dc5567aDC3F2FdC318",
    subgraphUrl: "http://localhost:8000/subgraphs/name/prize-savings/graphql",
  },
  84532: {
    chainId: 84532,
    usdc: "0xba50Cd2A20f6DA35D788639E581bca8d0B5d4D5f",
    prizeToken: "0xE76019C7A9e10081f0b4E9069cCD6c76Df3b10Fe",
    yieldVault: "0xf430cb6E2b85f99222fBFA6dFEa18Ff60FA6B32a",
    twabController: "0x9766dfA8bd7A0C8df6D43E9e2CFF46642DC2E2d9",
    prizePool: "0xE298cbEF9a06C49d0d56b639D200F9457f604612",
    rngRelay: "0xe989F59B8884dE3E4D6D95121675074734Aa971e",
    vrfCoordinator: "0x5C210eF41CD1a72de73bF76eC39637bB0d3d7BEE",
    prizeVault: "0xfE07F79A8BB3881b9DC06Ae46b508624a31013EB",
    liquidationPair: "0x8Cc88e85ca6196c6cef44C2Efa4298fb929B34d8",
    subgraphUrl: "https://api.studio.thegraph.com/query/1758189/prize-savings/0.1.0",
  },
};

function envAddress(value: string | undefined): `0x${string}` | undefined {
  if (value && /^0x[0-9a-fA-F]{40}$/.test(value)) return value as `0x${string}`;
  return undefined;
}

/** 静态读取 NEXT_PUBLIC_*，确保浏览器端被 Next.js 内联。 */
function envDeployment(): Partial<Deployment> {
  return {
    usdc: envAddress(process.env.NEXT_PUBLIC_USDC),
    prizeToken: envAddress(process.env.NEXT_PUBLIC_PRIZE_TOKEN),
    yieldVault: envAddress(process.env.NEXT_PUBLIC_YIELD_VAULT),
    twabController: envAddress(process.env.NEXT_PUBLIC_TWAB_CONTROLLER),
    prizePool: envAddress(process.env.NEXT_PUBLIC_PRIZE_POOL),
    rngRelay: envAddress(process.env.NEXT_PUBLIC_RNG_RELAY),
    vrfCoordinator: envAddress(process.env.NEXT_PUBLIC_VRF_COORDINATOR),
    prizeVault: envAddress(process.env.NEXT_PUBLIC_PRIZE_VAULT),
    liquidationPair: envAddress(process.env.NEXT_PUBLIC_LIQUIDATION_PAIR),
    subgraphUrl: process.env.NEXT_PUBLIC_SUBGRAPH_URL || undefined,
  };
}

/**
 * 解析当前链的部署地址：
 * - 已知链（DEPLOYMENTS 中有登记）：env 覆盖优先，缺省回落 map 值。
 * - 未知链（map 中无登记）：完全由 env 提供，缺任意字段则抛错（前端 catch 后显示「未配置」）。
 */
export function getDeployment(chainId: number): Deployment {
  const base = DEPLOYMENTS[chainId];
  const env = envDeployment();

  if (!base) {
    const missing = (Object.keys(env) as (keyof Deployment)[]).filter(
      (k) => k !== "chainId" && k !== "subgraphUrl" && !env[k],
    );
    if (missing.length) {
      throw new Error(
        `No deployment for chainId ${chainId}; missing env: ${missing.join(", ")}`,
      );
    }
    return {
      chainId,
      usdc: env.usdc!,
      prizeToken: env.prizeToken!,
      yieldVault: env.yieldVault!,
      twabController: env.twabController!,
      prizePool: env.prizePool!,
      rngRelay: env.rngRelay!,
      vrfCoordinator: env.vrfCoordinator!,
      prizeVault: env.prizeVault!,
      liquidationPair: env.liquidationPair!,
      subgraphUrl: env.subgraphUrl,
    };
  }

  return {
    chainId,
    usdc: env.usdc ?? base.usdc,
    prizeToken: env.prizeToken ?? base.prizeToken,
    yieldVault: env.yieldVault ?? base.yieldVault,
    twabController: env.twabController ?? base.twabController,
    prizePool: env.prizePool ?? base.prizePool,
    rngRelay: env.rngRelay ?? base.rngRelay,
    vrfCoordinator: env.vrfCoordinator ?? base.vrfCoordinator,
    prizeVault: env.prizeVault ?? base.prizeVault,
    liquidationPair: env.liquidationPair ?? base.liquidationPair,
    subgraphUrl: env.subgraphUrl ?? base.subgraphUrl,
  };
}