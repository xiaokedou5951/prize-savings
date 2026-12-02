// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Test } from "forge-std/Test.sol";

import { MockERC20 } from "../src/mocks/MockERC20.sol";
import { RoundingMockERC4626 } from "../src/mocks/RoundingMockERC4626.sol";
import { SimpleTwabController } from "../src/TwabController/SimpleTwabController.sol";
import { PrizeVault } from "../src/PrizeVault/PrizeVault.sol";

/// @title  RoundingInvariantsTest
/// @notice 用会舍入的收益源复现零损失不变量破缺，并验证 buffer 捐赠修复。
/// @dev    现有 Invariants.t.sol 用恒等 MockERC4626，永远抓不到本 bug；
///         本文件用 RoundingMockERC4626 补足该覆盖缺口。
contract RoundingInvariantsTest is Test {
    MockERC20 internal asset;
    RoundingMockERC4626 internal yieldVault;
    SimpleTwabController internal twab;
    PrizeVault internal vault;

    address internal constant OWNER = address(0x0A);

    function setUp() public {
        asset = new MockERC20("USD Coin", "USDC", 6);
        yieldVault = new RoundingMockERC4626(asset);
        twab = new SimpleTwabController();
        vault = new PrizeVault(asset, yieldVault, twab, "Prize Vault USDC", "pvUSDC", OWNER);
        twab.setVault(address(vault));
    }

    function _user(uint256 i) internal pure returns (address) {
        return address(uint160(i + 1));
    }

    /// @notice 复现：无 buffer 时，取整收益源使 totalAssets() < totalSupply()，全额 redeem revert。
    function test_fuzz_rounding_reproduces_zero_loss_violation(uint256 seed, uint256 amount) public {
        amount = bound(amount, 1e6, 1_000_000e6); // >= 1 USDC，保证舍入损耗 >= 1 单位
        address user = _user(seed % 10);

        asset.mint(user, amount);
        vm.prank(user);
        asset.approve(address(vault), type(uint256).max);

        vm.prank(user);
        uint256 shares = vault.deposit(amount, user);

        // bug 复现：恒等份额记账下，回读资产 < 份额本金
        assertLt(vault.totalAssets(), vault.totalSupply(), "rounding causes totalAssets < totalSupply");
        assertEq(twab.totalSupply(), vault.totalSupply(), "share conservation still holds");

        // 全额赎回 revert：本金不足（transfer amount exceeds balance）
        vm.prank(user);
        vm.expectRevert();
        vault.redeem(shares, user, user);
    }

    /// @notice 修复：直接向 PrizeVault 转 loose USDC（不 mint 份额）抬高 totalAssets，
    ///         不变量恢复，全额赎回成功、本金完整返回。
    function test_fuzz_buffer_transfer_restores_invariant(uint256 seed, uint256 amount) public {
        amount = bound(amount, 1e6, 1_000_000e6);
        address user = _user(seed % 10);

        asset.mint(user, amount);
        vm.prank(user);
        asset.approve(address(vault), type(uint256).max);

        vm.prank(user);
        vault.deposit(amount, user);

        uint256 deficit = vault.totalSupply() - vault.totalAssets();
        assertGt(deficit, 0, "precondition: deficit exists before buffer");

        // 部署者/任意人直接转 loose USDC 进 vault（不调 deposit、不 mint 份额）
        uint256 buffer = deficit + 1;
        asset.mint(OWNER, buffer);
        vm.prank(OWNER);
        asset.transfer(address(vault), buffer);

        assertGe(vault.totalAssets(), vault.totalSupply(), "invariant restored after buffer");

        uint256 shares = vault.balanceOf(user);
        vm.prank(user);
        uint256 redeemed = vault.redeem(shares, user, user);
        assertEq(redeemed, amount, "full principal returned");
        assertEq(asset.balanceOf(user), amount, "principal back to user");
    }

    /// @notice 多用户累积：每笔存款都吃舍入，buffer 必须覆盖累积损耗而非单笔。
    function test_buffer_must_cover_cumulative_rounding() public {
        address u1 = _user(1);
        address u2 = _user(2);
        uint256 amt = 100e6;

        asset.mint(u1, amt);
        asset.mint(u2, amt);
        vm.prank(u1);
        asset.approve(address(vault), type(uint256).max);
        vm.prank(u2);
        asset.approve(address(vault), type(uint256).max);

        vm.prank(u1);
        vault.deposit(amt, u1);
        vm.prank(u2);
        vault.deposit(amt, u2);

        uint256 deficit = vault.totalSupply() - vault.totalAssets();
        assertGe(deficit, 2, "cumulative deficit from two deposits");

        // 只补 1 单位仍破缺
        asset.mint(OWNER, 1);
        vm.prank(OWNER);
        asset.transfer(address(vault), 1);
        assertLt(vault.totalAssets(), vault.totalSupply(), "insufficient buffer still violates invariant");

        // 补满后恢复
        uint256 need = vault.totalSupply() - vault.totalAssets();
        asset.mint(OWNER, need + 1);
        vm.prank(OWNER);
        asset.transfer(address(vault), need + 1);
        assertGe(vault.totalAssets(), vault.totalSupply(), "invariant restored with full buffer");
    }
}
