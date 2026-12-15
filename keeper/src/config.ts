import "dotenv/config";

/**
 * keeper 运行配置。私钥 / RPC 必填，其余有合理默认值。
 * 所有金额类 env 用字符串解析为 bigint（避免超过 Number.MAX_SAFE_INTEGER）。
 * dryRun 作用于全部 keeper 写交易（清算 approve/swap + 开奖 requestDraw），非仅清算。
 */
export interface KeeperConfig {
  rpcUrl: string;
  privateKey: `0x${string}`;
  pollIntervalMs: number;
  maxAmountOut?: bigint;
  dryRun: boolean;
  // DrawFailed 退避
  drawBackoffBaseMs: number;
  drawBackoffCapMs: number;
  // 卡住交易的 gas bump
  gasBumpMultiplier: number;
  gasBumpMaxAttempts: number;
  gasBumpPerAttemptTimeoutMs: number;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

function parseBool(v: string | undefined): boolean {
  return v === "true" || v === "1";
}

function parsePositiveInt(name: string, v: string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${v}`);
  }
  return n;
}

function parsePositiveNumber(name: string, v: string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive number, got: ${v}`);
  }
  return n;
}

function parseOptionalBigInt(name: string, v: string | undefined): bigint | undefined {
  if (v === undefined || v === "") return undefined;
  if (!/^\d+$/.test(v)) {
    throw new Error(`${name} must be a non-negative integer string, got: ${v}`);
  }
  return BigInt(v);
}

export function loadConfig(): KeeperConfig {
  const privateKey = requireEnv("PRIVATE_KEY");
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("PRIVATE_KEY must be a 0x-prefixed 32-byte (64 hex chars) private key");
  }
  const gasBumpMultiplier = parsePositiveNumber("GAS_BUMP_MULTIPLIER", process.env.GAS_BUMP_MULTIPLIER, 1.5);
  if (gasBumpMultiplier <= 1.1) {
    throw new Error(
      `GAS_BUMP_MULTIPLIER must be > 1.1 (replacement tx requires >=110% of prior fee), got: ${gasBumpMultiplier}`,
    );
  }
  return {
    rpcUrl: requireEnv("RPC_URL"),
    privateKey: privateKey as `0x${string}`,
    pollIntervalMs: parsePositiveInt(
      "LIQUIDATION_POLL_INTERVAL_MS",
      process.env.LIQUIDATION_POLL_INTERVAL_MS,
      15_000,
    ),
    maxAmountOut: parseOptionalBigInt("LIQUIDATION_MAX_AMOUNT_OUT", process.env.LIQUIDATION_MAX_AMOUNT_OUT),
    dryRun: parseBool(process.env.LIQUIDATION_DRY_RUN),
    drawBackoffBaseMs: parsePositiveInt("DRAW_BACKOFF_BASE_MS", process.env.DRAW_BACKOFF_BASE_MS, 60_000),
    drawBackoffCapMs: parsePositiveInt("DRAW_BACKOFF_CAP_MS", process.env.DRAW_BACKOFF_CAP_MS, 1_800_000),
    gasBumpMultiplier,
    gasBumpMaxAttempts: parsePositiveInt("GAS_BUMP_MAX_ATTEMPTS", process.env.GAS_BUMP_MAX_ATTEMPTS, 3),
    gasBumpPerAttemptTimeoutMs: parsePositiveInt(
      "GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS",
      process.env.GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS,
      90_000,
    ),
  };
}
