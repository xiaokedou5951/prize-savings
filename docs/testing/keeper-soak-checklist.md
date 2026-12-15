# Keeper 主网硬化 — Testnet Soak 验收清单（V6）

> 对应 [known-risks.md](../audit/known-risks.md) R9 的 testnet soak 验收环节（**V6 已于 2026-12-15 通过**，见末尾「Soak 记录」）。
> 硬化实现见 [keeper/ARCHITECTURE.md](../../keeper/ARCHITECTURE.md)「退避与 gas bump」，代码入口 [keeper/src/gas.ts](../../keeper/src/gas.ts) / [keeper/src/draw.ts](../../keeper/src/draw.ts)。
> V6 通过后，R9 及 `keeper/ARCHITECTURE.md` / `docs/architecture/deployment.md` 相关措辞已翻为「已缓解 / 已验证」（计划 Step 6b 已完成）。

## 前置条件

- Base Sepolia（84532）上合约已部署，前端 `NEXT_PUBLIC_CHAIN_ID=84532`。
- 奖池有存款与收益，`drawPeriod` 为默认 1 天（或调小以加速，需 owner 权限）。
- keeper 钱包（`PRIVATE_KEY` 对应地址）有 ≥0.05 ETH（VRF 费用 + gas）与少量奖币（清算用）。
- **不设置任何 `GAS_BUMP_*` / `DRAW_BACKOFF_*` 覆盖**，用默认值跑 soak（验证默认行为合理）。

## 运行

```bash
cd keeper
RPC_URL=<base-sepolia-rpc> PRIVATE_KEY=<0x...> pnpm start
# 日志落盘便于回溯：
RPC_URL=... PRIVATE_KEY=... pnpm start 2>&1 | tee keeper-soak.log
```

## 验收标准（全部满足才算 V6 通过）

| # | 检查项 | 怎么看 | 通过条件 |
|---|--------|--------|----------|
| 1 | 正常开奖不触发 spurious bump | 日志 | 整个 soak 期间 `[gas-bump]` 行 = 0（测试网低拥堵，正常费率应在 90s 内确认） |
| 2 | 退避不在正常 draw 上误触发 | 日志 | `DrawFailed #` 行 = 0，且没有 `[draw] in backoff cooldown` 行（除非人为制造 awardDraw revert） |
| 3 | 无 nonce 异常 / 重复开奖 | 链上 + 日志 | 每次 `requestDraw` 后 `DrawRequested` 事件恰好 1 次、随后 `DrawFulfilled`；keeper 地址 nonce 单调 +1，无跳号、无同一 nonce 多笔确认 |
| 4 | 无错误日志刷屏 | 日志 | `[keeper] draw tick error` / `[retry]` 行在正常周期内 = 0（仅在主动制造故障时出现可接受） |
| 5 | 至少 3 个完整 draw 周期闭环 | 链上 | `requestDraw → DrawFulfilled → nextDrawStart 推进` 连续发生 ≥3 次 |
| 6 | 清算路径无回归 | 日志 | 有可清算收益时出现 `[liquidation] swapped ...` 且无 `nonce too low` / `replacement underpriced` 致死报错 |

## 可选：主动注入故障（验证硬化真正生效）

> 这些是「证明退避 / bump 不是死代码」的加分项，非 soak 必做。

1. **DrawFailed 退避**：临时把 `callbackGasLimit` 调到极小（owner 调 `RngRelay.setCallbackGasLimit(1)`）使 `awardDraw` revert → 观察日志出现 `DrawFailed #1`、`Backing off Ns before retry`、冷却期内 `[draw] in backoff cooldown`；调回正常值后下一周期 draw 推进 → 退避计数应自动清零。
2. **gas bump 路径**：把 `GAS_BUMP_PER_ATTEMPT_TIMEOUT_MS` 临时设为 `2000`，在 Base Sepolia 低拥堵期观察：若交易 2s 内未确认则出现 `[gas-bump] attempt 1/3 unconfirmed ... bumping (nonce=N, submitted=1)`，同 nonce 重发后最终确认，nonce 仅 +1（无重复）。**注意：测试网低拥堵下大概率不会触发，触发不到也不视为失败**——只要默认 90s 路径无 spurious bump 即可。
3. **nonce 竞争窗口**：keeper 发 `requestDraw` 的同时，用另一个钱包对同一 nonce 发一笔 gas 更高的 tx（仅当 keeper 与该钱包地址相同才有意义，实操困难；此路径已由 `gas.ts` 的 `findConfirmedReceipt` 守卫 + anvil 单测覆盖，soak 不强制）。

## 失败处理

- 若后续重跑 soak 出现失败 → R9 回滚为「已实现待验证」，记录失败现象到本文件末尾「Soak 记录」，回到代码定位。
- 常见误报：测试网 RPC 短暂断连导致的 `[retry]` 行属正常（`withRetry` 兜底），不算失败。

## Soak 记录

- **状态：✅ V6 已通过（2026-12-15）**
- 日志：[`keeper/keeper-soak.log`](../../keeper/keeper-soak.log)
- 环境：Base Sepolia（chainId=84532），默认参数（无 `GAS_BUMP_*` / `DRAW_BACKOFF_*` 覆盖）
- 起止：2026-12-15 22:45:39 → 22:47:25
- 完整 draw 周期数：**7**（要求 ≥3）—— 每个均为 `requestDraw OK → in flight → fulfilled → draw advanced` 干净闭环
- 各验收项：
  - ① 无 spurious bump：`[gas-bump]` 行 = 0 ✅
  - ② 无误退避：`DrawFailed #` / `backoff cooldown` 行 = 0 ✅
  - ③ 无 nonce 异常 / 重复：7 笔不同 tx hash、7 个不同 requestId，各 fulfill 一次，draw 每次推进 ✅
  - ④ 无错误刷屏：`draw tick error` / `[retry]` 行 = 0 ✅
  - ⑤ ≥3 周期：7 ✅
  - ⑥ 清算路径：窗口内无可清算收益，无 `swapped` 日志（符合「有收益时才 swap」的验收前提），无 `nonce too low` / `replacement underpriced` 报错 ✅（条件满足）
- R9 已翻为「已缓解」；Step 6b 文档翻转完成。
