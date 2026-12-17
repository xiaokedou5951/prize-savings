import type { Deployment } from "./deployment-types";
import { GENERATED_DEPLOYMENTS } from "./generated/deployments";

export type { Deployment } from "./deployment-types";

/**
 * 各链部署地址（由 scripts/sync-deployments.mjs 从
 * packages/contracts/deployments/<chainId>.json 生成，含 local 整链覆盖）。
 *
 * 事实源是 JSON 清单：正式地址提交入库；本地/临时部署写入
 * <chainId>.local.json（不入库），同 chainId 存在时整套替换正式记录，
 * 不做逐字段合并，避免混用不同批次部署。
 *
 * 不再支持 NEXT_PUBLIC_* 环境变量逐字段覆盖地址——链的选择由
 * NEXT_PUBLIC_CHAIN_ID（前端）/ RPC chainId（keeper）决定，地址统一由此解析。
 */
export const DEPLOYMENTS: Record<number, Deployment> = GENERATED_DEPLOYMENTS;

/**
 * 解析当前链的部署地址。
 * 找不到时抛出错误：说明该链尚未部署/登记，或生成文件缺失。
 */
export function getDeployment(chainId: number): Deployment {
  const deployment = DEPLOYMENTS[chainId];
  if (!deployment) {
    throw new Error(
      `No deployment for chainId ${chainId}. ` +
        `Add packages/contracts/deployments/${chainId}.json (or ${chainId}.local.json), ` +
        `then run \`pnpm contracts:generate\`.`,
    );
  }
  // 返回浅拷贝，避免调用方误改全局映射。
  return { ...deployment };
}
