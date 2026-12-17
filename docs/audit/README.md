# 审计准备包（Audit Prep Package）

> 面向 M1 第三方审计的自包含入口。本包是**审计员视角**的增量文档，不重复活文档内容；ABI、事件签名、部署地址以代码为单一事实源（SSOT），本文档一律链接不复制。
> 生成基准：commit **`1f4025e`**（`main`，2026-12-11）。审计时请以该 commit 的代码为准。

## 从哪读起

| 想了解 | 读哪篇 |
|--------|--------|
| 审计范围：哪些合约 in / out-of-scope、目标链、依赖版本 | [scope.md](./scope.md) |
| 形式化不变量：3 条全局 + per-contract，附代码行号与测试证据 | [invariants.md](./invariants.md) |
| 攻击面：角色权力矩阵、immutable/owner-settable 参数、资金入口、重入 CEI 自查、owner 公平性风险 | [attack-surface.md](./attack-surface.md) |
| 已知风险与残余风险：逐项缓解与等级 | [known-risks.md](./known-risks.md) |
| 测试覆盖映射与未覆盖项 | [test-coverage.md](./test-coverage.md) |

## 与活文档的关系

本包**链接**而非复制以下已有文档，审计员可按需深入：

- 系统总览与资金流：[architecture/overview.md](../architecture/overview.md)
- 合约职责、开奖状态机、中奖算法：[architecture/contracts.md](../architecture/contracts.md)
- 模块间 ABI/地址/事件共享：[architecture/module-contracts.md](../architecture/module-contracts.md)
- 部署配置与环境变量矩阵：[architecture/deployment.md](../architecture/deployment.md)
- 模块内部细节：[contracts/ARCHITECTURE.md](../../contracts/ARCHITECTURE.md)（合约）、[keeper/ARCHITECTURE.md](../../keeper/ARCHITECTURE.md)、[subgraph/ARCHITECTURE.md](../../subgraph/ARCHITECTURE.md)
- 端到端手工验证（含测试网真实 VRF 开奖记录）：[testing/manual-e2e-v2.1.md](../testing/manual-e2e-v2.1.md)
- 项目进度与硬证据快照：[project-status.md](../project-status.md)
- 冻结设计（产品/协议权威）：[prd/prize-savings-lottery-design.md](../prd/prize-savings-lottery-design.md)
- 决策记录（ADR）：[decisions/](../decisions/)

## 如何构建与测试（复现验证结果）

在仓库根执行：

```bash
# 安装合约依赖（首次 / 干净检出）
bash contracts/install-deps.sh

# 编译
forge build --root contracts

# 格式检查
forge fmt --root contracts --check

# 测试（预期：61 passed / 0 failed / 1 skipped）
forge test --root contracts

# 主网 fork 测试（需 BASE_RPC_URL，跑 StataToken 主路径）
BASE_RPC_URL=<your-rpc> forge test --root contracts --match-test ForkStata
```

> `ForkStataYield` 套件在无 `BASE_RPC_URL` 时预期 skip，非失败。

## SSOT 指针（审计员核对地址 / ABI 时用）

- 部署地址（31337 / 84532）：[packages/contracts/deployments/](../../packages/contracts/deployments/)（`<chainId>.json`，经 `getDeployment()` 解析）
- ABI 常量（TS，前端/keeper 消费）：[packages/contracts/src/abis/](../../packages/contracts/src/abis/)
- 接口签名（Solidity）：[contracts/src/interfaces/](../../contracts/src/interfaces/)

## 维护说明

- 本包随代码同步更新：合约逻辑、权限、参数、测试有变动时，须同步刷新 [invariants.md](./invariants.md) / [attack-surface.md](./attack-surface.md) / [test-coverage.md](./test-coverage.md) 的行号与命题。
- 行号引用会随提交漂移，以代码锚点（函数/修饰器名）为准；行号仅辅助。
- 若本包与活文档冲突，以**代码与活文档**为准，本包尽快订正。
