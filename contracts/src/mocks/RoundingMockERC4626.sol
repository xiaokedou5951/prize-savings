// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import { MockERC20 } from "./MockERC20.sol";
import { MockERC4626 } from "./MockERC4626.sol";

/// @title  RoundingMockERC4626
/// @notice 复现真实 StataToken 的回读舍入损耗：已有存量流动性 + 汇率严格大于 1，
///         使后续每笔存款在「存 -> 回读 convertToAssets」的整数除法往返中损失 dust。
/// @dev    与 MockERC4626（恒等、无舍入）不同，本 mock 的 `totalAssets()` 回读
///         严格小于存入金额，复现主网/测试网 fork 上观察到的
///         `PrizeVault.totalAssets() < totalSupply()` 零损失不变量瞬时破缺。
///         要求底层 asset 是 MockERC20（构造期自充流动性）。
contract RoundingMockERC4626 is MockERC4626 {
    /// @notice 初始存量份额（发往死地址），单位与 asset 一致。
    uint256 public constant SEED_LIQUIDITY = 1_000_000e6;
    /// @notice 无份额捐赠，把汇率推到严格大于 1，触发整数除法舍入。
    uint256 public constant RATE_DRIFT_DONATION = 1;

    address internal constant DEAD = address(0xdEaD);

    constructor(IERC20 asset_) MockERC4626(asset_) {
        // 自充：先把 SEED + DONATION 铸给本合约，approve 自己，再用内部 _deposit 把
        // SEED 存成死份额（汇率 == 1），剩余 DONATION 成为无份额盈余 → 汇率 > 1。
        // 用 _deposit 而非 this.deposit：构造期 address(this) 尚无代码，外部自调用会失败。
        // approve(address(this)) 是因为 OZ ERC20.transferFrom 即使 from==msg.sender
        // 也会校验 allowance（无免审批捷径）。
        MockERC20 mockAsset = MockERC20(address(asset_));
        mockAsset.mint(address(this), SEED_LIQUIDITY + RATE_DRIFT_DONATION);
        mockAsset.approve(address(this), SEED_LIQUIDITY);
        _deposit(address(this), DEAD, SEED_LIQUIDITY, SEED_LIQUIDITY);
    }
}
