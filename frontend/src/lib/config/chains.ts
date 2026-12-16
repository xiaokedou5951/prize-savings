import { base, baseSepolia, foundry } from "wagmi/chains";
import type { Chain } from "wagmi/chains";

const DEFAULT_CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID ?? "31337");

// 8453 Base 主网 / 84532 Base Sepolia / 31337 本地 anvil；其余值回落本地链默认。
export const chains: [Chain, ...Chain[]] =
  DEFAULT_CHAIN_ID === 8453
    ? [base, baseSepolia, foundry]
    : DEFAULT_CHAIN_ID === 84532
      ? [baseSepolia, foundry]
      : [foundry, baseSepolia];
