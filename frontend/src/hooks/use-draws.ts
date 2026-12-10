"use client";

import { useQuery } from "@tanstack/react-query";
import { useDeployment } from "./use-deployment";

export interface DrawClaim {
  winner: `0x${string}`;
  tier: number;
  amount: bigint;
}

export interface Draw {
  drawId: number;
  winningRandomNumber: bigint;
  drawAmount: bigint;
  claims: DrawClaim[];
}

/** subgraph `Draw` 实体的 GraphQL 返回形状（金额/随机数字段序列化为字符串）。 */
interface SubgraphDrawRow {
  drawId: number;
  winningRandomNumber: string;
  drawAmount: string;
  claims: { winner: string; tier: number; amount: string }[];
}

const DRAWS_QUERY = `
  query Draws {
    draws(orderBy: drawId, orderDirection: desc, first: 1000) {
      drawId
      winningRandomNumber
      drawAmount
      claims {
        winner
        tier
        amount
      }
    }
  }
`;

/**
 * 从 subgraph 拉取历史开奖与中奖记录（倒序）。
 *
 * 说明：
 * - 金额/随机数是 The Graph `BigInt!` 标量，序列化为字符串，须 `BigInt()` 解析。
 * - GraphQL 出错时响应体只有 `{ errors: [...] }`，`data` 键整体缺失，须先判 errors。
 * - `first: 1000` 为单次上限，超出需 `skip` 分页（MVP 远未达）。
 * - 领取后 subgraph 有索引延迟，列表可能短暂滞后于链上。
 */
export function useDraws() {
  const d = useDeployment();
  const url = d?.subgraphUrl;

  return useQuery({
    queryKey: ["draws", url, d?.prizePool],
    queryFn: async () => {
      if (!url) return [] as Draw[];
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: DRAWS_QUERY }),
      });
      const body = await res.json();
      if (!res.ok || body.errors?.length) {
        throw new Error(body.errors?.[0]?.message ?? "subgraph error");
      }
      const rows = (body.data?.draws ?? []) as SubgraphDrawRow[];
      return rows
        .map<Draw>((row) => ({
          drawId: row.drawId,
          winningRandomNumber: BigInt(row.winningRandomNumber),
          drawAmount: BigInt(row.drawAmount),
          claims: row.claims.map((c) => ({
            winner: c.winner as `0x${string}`,
            tier: c.tier,
            amount: BigInt(c.amount),
          })),
        }))
        .sort((a, b) => b.drawId - a.drawId);
    },
    enabled: !!d && !!url,
    refetchInterval: 5000,
  });
}
