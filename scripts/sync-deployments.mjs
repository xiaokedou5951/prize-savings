#!/usr/bin/env node
/**
 * 部署清单同步工具：唯一事实源为 packages/contracts/deployments/<chainId>.json。
 *
 * 子命令：
 *   generate                    从 JSON 清单生成 SDK 的 generated/deployments.ts
 *                               与 subgraph 的 networks.json / networks.local.json。
 *   ingest <chainId> [...]      从 Foundry broadcast 解析地址，写回 JSON 清单后自动 generate。
 *
 * ingest 参数：
 *   --local            写入 <chainId>.local.json（本地/临时部署，不入库）
 *   --broadcast <path> run-latest.json 路径（默认 contracts/broadcast/Deploy.s.sol/<chainId>/run-latest.json）
 *   --network <name>   subgraph network 名（缺省依次取已有记录 → 内置映射）
 *   --shell            仅向 stdout 输出经过校验的 shell 赋值（日志走 stderr）
 *   --dry-run          只打印解析结果，不写任何文件
 *
 * 说明：地址是公开信息，正式清单入库；<chainId>.local.json 与生成物均不入库。
 * 脚本仅使用 Node 内置模块，不依赖第三方包。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const DEPLOYMENTS_DIR = join(ROOT, "packages", "contracts", "deployments");
const GENERATED_TS = join(ROOT, "packages", "contracts", "src", "generated", "deployments.ts");
const SUBGRAPH_NETWORKS = join(ROOT, "subgraph", "networks.json");
const SUBGRAPH_NETWORKS_LOCAL = join(ROOT, "subgraph", "networks.local.json");
const BROADCAST_ROOT = join(ROOT, "contracts", "broadcast", "Deploy.s.sol");

const ADDRESS_FIELDS = [
  "usdc",
  "prizeToken",
  "yieldVault",
  "twabController",
  "prizePool",
  "rngRelay",
  "vrfCoordinator",
  "prizeVault",
  "liquidationPair",
];

const NETWORK_BY_CHAIN = {
  31337: "mainnet",
  84532: "base-sepolia",
  8453: "base",
};

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

/** EVM 地址大小写不敏感比较（broadcast 的 receipt 为小写、arguments 常为 checksum）。 */
function sameAddr(a, b) {
  return String(a).toLowerCase() === String(b).toLowerCase();
}

function log(msg) {
  process.stderr.write(msg + "\n");
}

function assertAddress(value, label) {
  if (typeof value !== "string" || !ADDR_RE.test(value)) {
    throw new Error(`invalid address for ${label}: ${String(value)}`);
  }
  return value;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
}

/** 校验一条完整清单记录（9 个地址必填，chainId 为 number）。 */
function validateRecord(rec, source) {
  if (typeof rec.chainId !== "number") {
    throw new Error(`${source}: chainId 缺失或非 number`);
  }
  for (const f of ADDRESS_FIELDS) {
    assertAddress(rec[f], `${source}.${f}`);
  }
  if (rec.subgraphUrl != null && typeof rec.subgraphUrl !== "string") {
    throw new Error(`${source}: subgraphUrl 类型非法`);
  }
  if (rec.network != null && typeof rec.network !== "string") {
    throw new Error(`${source}: network 类型非法`);
  }
  if (rec.startBlock != null && typeof rec.startBlock !== "number") {
    throw new Error(`${source}: startBlock 类型非法`);
  }
  return rec;
}

function listDeployments() {
  const formal = new Map();
  const local = new Map();
  if (!existsSync(DEPLOYMENTS_DIR)) return { formal, local };
  for (const name of readdirSync(DEPLOYMENTS_DIR)) {
    if (!name.endsWith(".json")) continue;
    const isLocal = name.endsWith(".local.json");
    const chainStr = isLocal ? name.slice(0, -".local.json".length) : name.slice(0, -".json".length);
    if (!/^\d+$/.test(chainStr)) {
      log(`skip non-chainId file: ${name}`);
      continue;
    }
    const chainId = Number(chainStr);
    const rec = validateRecord(readJson(join(DEPLOYMENTS_DIR, name)), name);
    if (rec.chainId !== chainId) {
      throw new Error(`${name}: 文件名 chainId(${chainId}) 与内容 chainId(${rec.chainId}) 不一致`);
    }
    (isLocal ? local : formal).set(chainId, rec);
  }
  return { formal, local };
}

/** 正式 + local 整链替换后的有效映射。 */
function effectiveDeployments() {
  const { formal, local } = listDeployments();
  const merged = new Map(formal);
  for (const [chainId, rec] of local) merged.set(chainId, rec);
  return { formal, local, merged };
}

function deploymentToRuntime(rec) {
  return {
    chainId: rec.chainId,
    usdc: rec.usdc,
    prizeToken: rec.prizeToken,
    yieldVault: rec.yieldVault,
    twabController: rec.twabController,
    prizePool: rec.prizePool,
    rngRelay: rec.rngRelay,
    vrfCoordinator: rec.vrfCoordinator,
    prizeVault: rec.prizeVault,
    liquidationPair: rec.liquidationPair,
    subgraphUrl: rec.subgraphUrl,
  };
}

function generateTs(merged) {
  const entries = [...merged.entries()].sort((a, b) => a[0] - b[0]);
  const lines = [];
  lines.push("// 此文件由 scripts/sync-deployments.mjs generate 自动生成，请勿手动编辑。");
  lines.push("// 事实源：packages/contracts/deployments/<chainId>.json；同 chainId 的");
  lines.push("// <chainId>.local.json 存在时整套替换正式清单（不做逐字段合并）。");
  lines.push('import type { Deployment } from "../deployment-types";');
  lines.push("");
  lines.push("export const GENERATED_DEPLOYMENTS: Record<number, Deployment> = {");
  for (const [chainId, rec] of entries) {
    const rt = deploymentToRuntime(rec);
    lines.push(`  ${JSON.stringify(String(chainId))}: {`);
    lines.push(`    chainId: ${rt.chainId},`);
    lines.push(`    usdc: ${JSON.stringify(rt.usdc)},`);
    lines.push(`    prizeToken: ${JSON.stringify(rt.prizeToken)},`);
    lines.push(`    yieldVault: ${JSON.stringify(rt.yieldVault)},`);
    lines.push(`    twabController: ${JSON.stringify(rt.twabController)},`);
    lines.push(`    prizePool: ${JSON.stringify(rt.prizePool)},`);
    lines.push(`    rngRelay: ${JSON.stringify(rt.rngRelay)},`);
    lines.push(`    vrfCoordinator: ${JSON.stringify(rt.vrfCoordinator)},`);
    lines.push(`    prizeVault: ${JSON.stringify(rt.prizeVault)},`);
    lines.push(`    liquidationPair: ${JSON.stringify(rt.liquidationPair)},`);
    lines.push(`    subgraphUrl: ${rt.subgraphUrl == null ? "undefined" : JSON.stringify(rt.subgraphUrl)}`);
    lines.push("  },");
  }
  lines.push("};");
  lines.push("");
  writeFileSync(GENERATED_TS, lines.join("\n"));
}

function subgraphRecord(rec) {
  return {
    network: rec.network,
    startBlock: rec.startBlock,
    prizePool: rec.prizePool,
    rngRelay: rec.rngRelay,
    liquidationPair: rec.liquidationPair,
    prizeVault: rec.prizeVault,
  };
}

function generateSubgraph(formal, local) {
  const f = {};
  for (const [chainId, rec] of [...formal.entries()].sort((a, b) => a[0] - b[0])) {
    if (rec.network == null || rec.startBlock == null) {
      throw new Error(`chain ${chainId}: 缺少 network/startBlock，无法生成 subgraph 配置`);
    }
    f[String(chainId)] = subgraphRecord(rec);
  }
  const l = {};
  for (const [chainId, rec] of [...local.entries()].sort((a, b) => a[0] - b[0])) {
    if (rec.network == null || rec.startBlock == null) {
      throw new Error(`chain ${chainId} (local): 缺少 network/startBlock，无法生成 subgraph 配置`);
    }
    l[String(chainId)] = subgraphRecord(rec);
  }
  writeJson(SUBGRAPH_NETWORKS, f);
  writeJson(SUBGRAPH_NETWORKS_LOCAL, l);
}

function generate() {
  const { formal, local, merged } = effectiveDeployments();
  mkdirSync(dirname(GENERATED_TS), { recursive: true });
  generateTs(merged);
  generateSubgraph(formal, local);
  log(`generated ${[...merged.keys()].length} chain deployment(s) → ${pathFromRoot(GENERATED_TS)}`);
  log(`generated subgraph networks (formal ${formal.size}, local ${local.size})`);
}

function pathFromRoot(p) {
  return p.startsWith(ROOT) ? p.slice(ROOT.length + 1) : p;
}

function parseArgs(argv) {
  const cmd = argv[0];
  const opts = {};
  if (cmd === "ingest" || cmd === "show") {
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--local") opts.local = true;
      else if (a === "--shell") opts.shell = true;
      else if (a === "--dry-run") opts.dryRun = true;
      else if (a === "--broadcast") opts.broadcast = argv[++i];
      else if (a === "--network") opts.network = argv[++i];
      else if (a === "--field") opts.field = argv[++i];
      else if (!opts.chainId) opts.chainId = a;
      else throw new Error(`unexpected arg: ${a}`);
    }
    if (cmd === "ingest") {
      if (!opts.chainId) throw new Error("ingest 需要 chainId 参数");
    } else if (!opts.chainId) {
      // show 缺省取 NEXT_PUBLIC_CHAIN_ID，再回落 31337（本地手册场景）。
      opts.chainId = process.env.NEXT_PUBLIC_CHAIN_ID || "31337";
    }
    if (!/^\d+$/.test(String(opts.chainId))) throw new Error(`chainId 必须为数字：${opts.chainId}`);
    opts.chainId = Number(opts.chainId);
  }
  return { cmd, opts };
}

/**
 * 只读查询当前生效的部署（formal + local 整链覆盖后的结果）。
 * - 默认打印完整 JSON；
 * - --field <name> 打印单个字段；
 * - --shell 打印测试手册 cast 配方惯用的短变量名（USDC/PRIZE/YIELD/...），
 *   与 ingest --shell 的规范长变量名（PRIZE_TOKEN/...）面向不同消费方。
 */
function showDeployment({ chainId, shell, field }) {
  const { merged } = effectiveDeployments();
  const rec = merged.get(chainId);
  if (!rec) {
    throw new Error(
      `No deployment for chainId ${chainId}. ` +
        `Add packages/contracts/deployments/${chainId}.json (or ${chainId}.local.json), ` +
        `or run a deploy script / ingest first.`,
    );
  }
  if (field) {
    if (!(field in rec)) {
      throw new Error(`unknown field "${field}" for chainId ${chainId}; available: ${Object.keys(rec).join(", ")}`);
    }
    process.stdout.write(`${rec[field] ?? ""}\n`);
    return;
  }
  if (shell) {
    const shortVars = {
      USDC: rec.usdc,
      PRIZE: rec.prizeToken,
      YIELD: rec.yieldVault,
      TWAB: rec.twabController,
      POOL: rec.prizePool,
      RNG_RELAY: rec.rngRelay,
      VRF: rec.vrfCoordinator,
      VAULT: rec.prizeVault,
      PAIR: rec.liquidationPair,
    };
    for (const [k, v] of Object.entries(shortVars)) process.stdout.write(`${k}=${v}\n`);
    return;
  }
  process.stdout.write(JSON.stringify(rec, null, 2) + "\n");
}

/**
 * 从 run-latest.json 解析 9 个地址。
 * 只依赖 CREATE 交易 + 构造参数交叉关联，不依赖 stdout 标签或部署序号：
 *  - PrizePool / RngRelay 按 contractName 定位（名称唯一稳定）；
 *  - PrizeVault 按「6 参且 args[2] == twabController」定位；
 *  - LiquidationPair 按「7 参且 args[2] == prizeVault 且 args[6] == prizePool」定位（contractName 可能误标）。
 */
function parseBroadcast(broadcastPath, expectedChainId) {
  if (!existsSync(broadcastPath)) {
    throw new Error(`broadcast 不存在：${broadcastPath}`);
  }
  const data = readJson(broadcastPath);
  if (data.chain !== expectedChainId) {
    throw new Error(`broadcast chain(${data.chain}) 与预期 chainId(${expectedChainId}) 不一致`);
  }

  const receiptByHash = new Map();
  for (const r of data.receipts || []) {
    if (r.transactionHash) receiptByHash.set(r.transactionHash, r);
  }

  const creates = [];
  for (const t of data.transactions || []) {
    if (t.transactionType !== "CREATE") continue;
    const receipt = receiptByHash.get(t.hash);
    if (!receipt || receipt.status !== "0x1") continue;
    // 优先取 transactions[].contractAddress：部分 Foundry broadcast 中 receipt.contractAddress
    // 对个别 CREATE 交易（如 LiquidationPair）为空，但 transactions[] 始终有值。
    const addr = t.contractAddress ?? receipt.contractAddress;
    creates.push({ name: t.contractName, addr, args: t.arguments || [], receipt });
  }

  let prizePool;
  let rngRelay;
  let vrfCoordinator;
  let prizeToken;
  let twabController;
  let prizeVault;
  let usdc;
  let yieldVault;
  let liquidationPair;

  const byName = (n) => creates.find((c) => c.name === n);
  const pool = byName("PrizePool");
  if (!pool) throw new Error("未在 broadcast 中找到 PrizePool CREATE 交易");
  prizePool = assertAddress(pool.addr, "prizePool");
  prizeToken = assertAddress(pool.args[0], "prizeToken");
  twabController = assertAddress(pool.args[1], "twabController");

  const relay = byName("RngRelay");
  if (!relay) throw new Error("未在 broadcast 中找到 RngRelay CREATE 交易");
  rngRelay = assertAddress(relay.addr, "rngRelay");
  vrfCoordinator = assertAddress(relay.args[0], "vrfCoordinator");
  if (!sameAddr(relay.args[1], prizePool)) {
    throw new Error("RngRelay 构造参数 args[1] 未指向 PrizePool，接线异常");
  }

  const vault = creates.find(
    (c) => c.args.length === 6 && sameAddr(c.args[2], twabController),
  );
  if (!vault) throw new Error("未找到「6 参且 args[2] 指向 TWAB」的 PrizeVault CREATE 交易");
  prizeVault = assertAddress(vault.addr, "prizeVault");
  usdc = assertAddress(vault.args[0], "usdc");
  yieldVault = assertAddress(vault.args[1], "yieldVault");

  const pair = creates.find(
    (c) => c.args.length === 7 && sameAddr(c.args[2], prizeVault) && sameAddr(c.args[6], prizePool),
  );
  if (!pair) throw new Error("未找到「7 参且 args[2]=PrizeVault 且 args[6]=PrizePool」的 LiquidationPair CREATE 交易");
  liquidationPair = assertAddress(pair.addr, "liquidationPair");

  const startBlock = Math.min(
    parseInt(pool.receipt.blockNumber, 16),
    parseInt(relay.receipt.blockNumber, 16),
    parseInt(vault.receipt.blockNumber, 16),
    parseInt(pair.receipt.blockNumber, 16),
  );

  return {
    chainId: expectedChainId,
    usdc,
    prizeToken,
    yieldVault,
    twabController,
    prizePool,
    rngRelay,
    vrfCoordinator,
    prizeVault,
    liquidationPair,
    startBlock,
  };
}

function ingest({ chainId, local, broadcast, network, shell, dryRun }) {
  const broadcastPath = broadcast || join(BROADCAST_ROOT, String(chainId), "run-latest.json");
  const parsed = parseBroadcast(broadcastPath, chainId);

  const { formal, local: locals } = listDeployments();
  const existing = (local ? locals : formal).get(chainId);
  const formalExisting = formal.get(chainId);

  // network：--network > 已有记录 > 内置映射 > 报错
  let net = network || existing?.network || formalExisting?.network || NETWORK_BY_CHAIN[chainId];
  if (!net) {
    throw new Error(
      `chain ${chainId}: 无法确定 subgraph network，请用 --network 指定（内置映射：${Object.keys(NETWORK_BY_CHAIN).join(", ")}）`,
    );
  }

  // startBlock：
  //   - 同类型记录已存在：取「较小值」，避免重新部署后向前跳过事件；
  //   - local 首次创建且 formal 存在：继承 formal 的 startBlock（同一链索引起点一致）；
  //   - 全新链：取本次推导的最小部署块高。
  let startBlock;
  if (existing && typeof existing.startBlock === "number") {
    startBlock = Math.min(existing.startBlock, parsed.startBlock);
  } else if (formalExisting && typeof formalExisting.startBlock === "number") {
    startBlock = formalExisting.startBlock;
  } else {
    startBlock = parsed.startBlock;
  }

  const record = {
    chainId,
    network: net,
    startBlock,
    subgraphUrl: existing?.subgraphUrl ?? formalExisting?.subgraphUrl,
    usdc: parsed.usdc,
    prizeToken: parsed.prizeToken,
    yieldVault: parsed.yieldVault,
    twabController: parsed.twabController,
    prizePool: parsed.prizePool,
    rngRelay: parsed.rngRelay,
    vrfCoordinator: parsed.vrfCoordinator,
    prizeVault: parsed.prizeVault,
    liquidationPair: parsed.liquidationPair,
  };
  validateRecord(record, `<chainId ${chainId}>`);

  if (shell) {
    const shellVars = {
      USDC: record.usdc,
      PRIZE_TOKEN: record.prizeToken,
      YIELD_VAULT: record.yieldVault,
      TWAB_CONTROLLER: record.twabController,
      PRIZE_POOL: record.prizePool,
      RNG_RELAY: record.rngRelay,
      VRF_COORDINATOR: record.vrfCoordinator,
      PRIZE_VAULT: record.prizeVault,
      LIQUIDATION_PAIR: record.liquidationPair,
    };
    for (const [k, v] of Object.entries(shellVars)) {
      process.stdout.write(`${k}=${v}\n`);
    }
  }

  if (dryRun) {
    log(`[dry-run] chain ${chainId} 解析结果（${local ? "local" : "formal"}）：`);
    log(`  network=${record.network} startBlock=${record.startBlock}`);
    for (const f of ADDRESS_FIELDS) log(`  ${f}=${record[f]}`);
    log(`  subgraphUrl=${record.subgraphUrl ?? "(none)"}`);
    return;
  }

  const target = join(DEPLOYMENTS_DIR, `${chainId}${local ? ".local" : ""}.json`);
  mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  writeJson(target, record);
  log(`wrote ${pathFromRoot(target)}`);

  generate();
}

const { cmd, opts } = parseArgs(process.argv.slice(2));

try {
  if (cmd === "generate") {
    generate();
  } else if (cmd === "ingest") {
    ingest(opts);
  } else if (cmd === "show") {
    showDeployment(opts);
  } else {
    log(
      "用法：\n" +
        "  node scripts/sync-deployments.mjs generate\n" +
        "  node scripts/sync-deployments.mjs ingest <chainId> [--local] [--broadcast <path>] [--network <name>] [--shell] [--dry-run]\n" +
        "  node scripts/sync-deployments.mjs show [chainId] [--shell] [--field <name>]",
    );
    process.exit(2);
  }
} catch (err) {
  log(`错误：${err.message}`);
  process.exit(1);
}
