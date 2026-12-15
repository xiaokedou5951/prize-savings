import { createPublicClient, createWalletClient, http, defineChain, type Chain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia, foundry } from "viem/chains";
import { getDeployment } from "@prize-savings/contracts";

/**
 * 根据 RPC 返回的 chainId 解析 viem chain 对象。
 * 必须传真实 chain：Base 是 EIP-1559 费率市场，不传 chain 会退化（费率估算错误）。
 * 已知链用官方预设；未知链兜底 defineChain（仅保证 tx 序列化可用，不保证费率最优）。
 */
function resolveChain(chainId: number, rpcUrl: string): Chain {
  if (chainId === base.id) return base;
  if (chainId === baseSepolia.id) return baseSepolia;
  if (chainId === foundry.id) return foundry;
  return defineChain({
    id: chainId,
    name: "unknown",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

// 注意：返回类型用 Awaited<ReturnType<...>> 推断（见文件末尾），不手写 WalletClient 别名——
// 否则会把 createWalletClient 的具体 chain 泛型擦成 undefined，导致 writeContract 要求显式传 chain。
export async function createClients(rpcUrl: string, privateKey: `0x${string}`) {
  const account = privateKeyToAccount(privateKey);

  // 先用无 chain 的探针取 chainId，再据此选 chain 构造正式客户端。
  const probe = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await probe.getChainId();

  const deployment = getDeployment(chainId); // 未知链（非 31337/84532 且无 env override）会抛错
  const chain = resolveChain(chainId, rpcUrl);
  const transport = http(rpcUrl);

  const publicClient = createPublicClient({ chain, transport });
  const walletClient = createWalletClient({ account, chain, transport });

  return {
    publicClient,
    walletClient,
    deployment,
    chainId,
    keeperAddress: account.address,
  };
}

export type Clients = Awaited<ReturnType<typeof createClients>>;
