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
