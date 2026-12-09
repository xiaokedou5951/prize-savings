#!/usr/bin/env node
/**
 * 用 mustache 把 subgraph.template.yaml 渲染成 subgraph.yaml，按目标链注入
 * network / startBlock / 各 dataSource 地址。地址与 startBlock 来自 networks.json
 * （其值是 packages/contracts DEPLOYMENTS 的副本，见 module-contracts.md 的副本链路说明）。
 *
 * 用法（subgraph/ 目录或仓库根）：
 *   SUBGRAPH_NETWORK=84532 node subgraph/prepare.mjs   # 默认 84532
 *   SUBGRAPH_NETWORK=31337 node subgraph/prepare.mjs   # 本地 anvil
 *
 * subgraph.yaml 是生成产物并提交入库，CI 会 `git diff --exit-code` 校验它与模板同步。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import mustache from "mustache";

const here = dirname(fileURLToPath(import.meta.url));
const networks = JSON.parse(readFileSync(join(here, "networks.json"), "utf8"));

const chainId = process.env.SUBGRAPH_NETWORK || "84532";
const cfg = networks[chainId];
if (!cfg) {
  console.error(
    `Unknown SUBGRAPH_NETWORK=${chainId}; available: ${Object.keys(networks).join(", ")}`,
  );
  process.exit(1);
}

const template = readFileSync(join(here, "subgraph.template.yaml"), "utf8");
const rendered = mustache.render(template, { ...cfg, chainId });
writeFileSync(join(here, "subgraph.yaml"), rendered);
console.log(`rendered subgraph.yaml for chain ${chainId} (network=${cfg.network}, startBlock=${cfg.startBlock})`);
