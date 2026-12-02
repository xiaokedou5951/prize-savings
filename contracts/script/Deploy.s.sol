// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { Script, console } from "forge-std/Script.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { IERC4626 } from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import { MockERC20 } from "../src/mocks/MockERC20.sol";
import { MockERC4626 } from "../src/mocks/MockERC4626.sol";
import { ITwabController } from "../src/interfaces/ITwabController.sol";
import { TwabController } from "../src/TwabController/TwabController.sol";
import { SimpleTwabController } from "../src/TwabController/SimpleTwabController.sol";
import { ObservationTwabController } from "../src/TwabController/ObservationTwabController.sol";
import { PrizeVault } from "../src/PrizeVault/PrizeVault.sol";
import { PrizePool } from "../src/PrizePool/PrizePool.sol";
import { LiquidationPair } from "../src/LiquidationPair/LiquidationPair.sol";
import { AaveYieldVault, IAavePool, IAaveToken } from "../src/PrizeVault/AaveYieldVault.sol";
import { RngRelay } from "../src/RngRelay/RngRelay.sol";
import { VRFCoordinatorV2_5Mock } from "@chainlink/contracts/src/v0.8/vrf/mocks/VRFCoordinatorV2_5Mock.sol";

/// @notice 部署 + 组装 + 授权（M0 合约 MVP）。
/// @dev 通过环境变量选择实现与收益源（配置矩阵见 docs/architecture/deployment.md）：
///      - TWAB_MODE=simple|observation 选择 TWAB 实现；
///      - USDC_ADDRESS / PRIZE_TOKEN_ADDRESS 指向真实代币，缺省时本地部署 mock；
///      - 收益源三档：YIELD_VAULT_ADDRESS（现成 ERC-4626，主路径 Aave StataToken）
///        > AAVE_POOL+AAVE_ATOKEN（部署 AaveYieldVault 适配器 + 首充 seed）
///        > 仅 chainId 31337 允许 MockERC4626；
///      - 本金路径（USDC / 收益源）在非本地链上不允许 mock，缺配置直接 revert；
///        PRIZE 奖币不在本金路径，允许测试网 mock（脚本打印提示）。
///      - VRF：本地（31337）自动部署 VRFCoordinatorV2_5Mock + 创建订阅 + 注资；
///        非本地链必须显式配置 VRF_COORDINATOR / VRF_KEY_HASH / VRF_SUB_ID，否则 revert。
///      - DRAW_PERIOD_OFFSET：可选，uint256 秒级时间戳。非 0 时覆盖 PrizePool 的
///        drawPeriodOffset（默认 block.timestamp）。测试网设为过去时间可让首笔 draw
///        部署后立即可开奖，便于验证 VRF 回调；主网/本地请勿设置（保持默认）。
contract Deploy is Script {
    using SafeERC20 for IERC20;

    uint32 internal constant DAILY = 1 days;
    /// @notice 适配器首充默认金额（1_000 USDC），可用 AAVE_ADAPTER_SEED 覆盖。
    uint256 internal constant DEFAULT_ADAPTER_SEED = 1_000e6;
    /// @notice PrizeVault rounding buffer 默认金额（5 USDC），可用 PRIZE_VAULT_BUFFER 覆盖（设 0 跳过）。
    uint256 internal constant DEFAULT_VAULT_BUFFER = 5e6;
    /// @notice 死地址：seed 份额接收者，锁死首充份额以锚定适配器汇率。
    address internal constant DEAD_ADDRESS = address(0xdEaD);
    uint16 internal constant DEFAULT_VRF_REQUEST_CONFIRMATIONS = 3;
    uint32 internal constant DEFAULT_VRF_CALLBACK_GAS_LIMIT = 500_000;

    error DeployUsdcRequired(uint256 chainId);
    error DeployYieldSourceRequired(uint256 chainId);
    error DeployAaveConfigIncomplete(address pool, address aToken);
    error DeployYieldVaultAssetMismatch(address yieldVault, address usdc);
    error DeploySeedInsufficient(uint256 balance, uint256 seed);
    error DeployVaultBufferInsufficient(uint256 balance, uint256 buffer);
    error DeployVrfConfigRequired(uint256 chainId);

    function run() external {
        string memory mode = vm.envOr("TWAB_MODE", string("simple"));
        bool useObservation = keccak256(bytes(mode)) == keccak256(bytes("observation"));

        uint256 deployerPk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerPk);
        bool isLocal = block.chainid == 31337;

        // 确保 block.number >= 1：Chainlink VRF mock 的 createSubscription 内部
        // 使用 blockhash(block.number - 1)，在块高为 0 时会算术下溢 panic。
        // 在 startBroadcast 前调用，仅影响模拟环境，不产生广播交易。
        if (block.number < 1) vm.roll(1);

        vm.startBroadcast(deployerPk);

        // 1. 底层资产 USDC 与奖币
        (IERC20 usdc, IERC20 prizeToken) = _deployAssets(isLocal);

        // 2. 底层收益金库（三档回退）
        (IERC4626 yieldVault, string memory yvType) = _deployYieldVault(usdc, deployer, isLocal);

        // 3. TWAB 控制器（simple / observation 可配置切换）
        ITwabController twab = useObservation
            ? ITwabController(address(new ObservationTwabController()))
            : ITwabController(address(new SimpleTwabController()));

        // 4. 奖池（drawManager 临时设为 deployer，稍后交接给 RngRelay）
        //    periodOffset 默认 block.timestamp（主网/本地不变）；测试网可设 DRAW_PERIOD_OFFSET
        //    为过去时间，使首笔 draw 在部署后立即可开奖（窗口在过去，仅验开奖机制，不验中奖）。
        //    env 未设或为 0 时回落 block.timestamp（unix 时间戳远大于 0，不会误触发）。
        uint256 rawOffset = vm.envOr("DRAW_PERIOD_OFFSET", uint256(0));
        uint32 periodOffset = rawOffset != 0 ? uint32(rawOffset) : uint32(block.timestamp);
        PrizePool prizePool = new PrizePool(prizeToken, twab, DAILY, periodOffset, deployer);

        // 5. RngRelay（Chainlink VRF v2.5 consumer，作为 PrizePool 的 drawManager）
        (RngRelay rngRelay, address vrfCoordinator) = _deployRngRelay(prizePool, isLocal);
        prizePool.setDrawManager(address(rngRelay));

        // 6. PrizeVault
        PrizeVault vault = new PrizeVault(usdc, yieldVault, twab, "Prize Vault USDC", "pvUSDC", deployer);

        // 7. LiquidationPair（奖币进奖池，yield 给清算者）
        LiquidationPair pair =
            new LiquidationPair(prizeToken, usdc, vault, DAILY, periodOffset, 1e18, address(prizePool));

        // 8. 组装授权
        TwabController(address(twab)).setVault(address(vault));
        vault.setLiquidationPair(address(pair));

        // 9. 播种 PrizeVault rounding buffer（方案 A，非 mock 收益源）：
        //    真实 ERC-4626（StataToken / 适配器）存/取向舍入，恒等份额记账下
        //    totalAssets() < totalSupply()，会导致全额赎回 revert。直接转 loose USDC
        //    （不 mint 份额）抬高 totalAssets 吸收舍入尘。mock 收益源无舍入，跳过。
        _seedVaultBuffer(usdc, vault, deployer, yvType);

        vm.stopBroadcast();

        console.log("--- Prize Savings MVP deployed ---");
        console.log("ChainId    :", block.chainid);
        console.log("TWAB_MODE  :", mode);
        console.log("USDC       :", address(usdc));
        console.log("PrizeToken :", address(prizeToken));
        console.log("YieldVault :", address(yieldVault));
        console.log("YvType     :", yvType);
        console.log("Twab       :", address(twab));
        console.log("PrizePool  :", address(prizePool));
        console.log("VrfCoord   :", address(vrfCoordinator));
        console.log("RngRelay   :", address(rngRelay));
        console.log("PrizeVault :", address(vault));
        console.log("LiqPair    :", address(pair));
        console.log("drawOffset :", periodOffset);
    }

    /// @dev USDC：本金路径不允许 mock，非本地链必须显式配置；
    ///      奖币：允许测试网用 MockERC20（不在本金路径，liquidator 可公开 mint 换奖币）。
    function _deployAssets(bool isLocal) internal returns (IERC20 usdc, IERC20 prizeToken) {
        address usdcAddr = vm.envOr("USDC_ADDRESS", address(0));
        if (usdcAddr != address(0)) {
            usdc = IERC20(usdcAddr);
        } else if (isLocal) {
            usdc = IERC20(address(new MockERC20("USD Coin", "USDC", 6)));
        } else {
            revert DeployUsdcRequired(block.chainid);
        }

        address prizeAddr = vm.envOr("PRIZE_TOKEN_ADDRESS", address(0));
        if (prizeAddr != address(0)) {
            prizeToken = IERC20(prizeAddr);
        } else {
            prizeToken = IERC20(address(new MockERC20("Prize Token", "PRIZE", 18)));
            if (!isLocal) {
                console.log(
                    unicode"WARN: PRIZE_TOKEN_ADDRESS 未设置，测试网使用 MockERC20 奖币（liquidator 需自行 mint）"
                );
            }
        }
    }

    /// @dev 收益源三档：YIELD_VAULT_ADDRESS（现成 ERC-4626，主路径 Aave StataToken）
    ///      > AAVE_POOL+AAVE_ATOKEN（自研 AaveYieldVault 适配器 + 首充 seed 防通胀攻击）
    ///      > 仅 chainId 31337 允许 MockERC4626。
    function _deployYieldVault(IERC20 usdc, address deployer, bool isLocal)
        internal
        returns (IERC4626 yieldVault, string memory yvType)
    {
        address yieldVaultAddr = vm.envOr("YIELD_VAULT_ADDRESS", address(0));
        address aavePoolAddr = vm.envOr("AAVE_POOL", address(0));
        address aTokenAddr = vm.envOr("AAVE_ATOKEN", address(0));
        uint256 seed = vm.envOr("AAVE_ADAPTER_SEED", DEFAULT_ADAPTER_SEED);

        if (yieldVaultAddr != address(0)) {
            yieldVault = IERC4626(yieldVaultAddr);
            if (yieldVault.asset() != address(usdc)) {
                revert DeployYieldVaultAssetMismatch(yieldVaultAddr, address(usdc));
            }
            yvType = "stata";
            if (yieldVault.totalSupply() == 0) {
                console.log(
                    unicode"WARN: YIELD_VAULT 份额 totalSupply == 0：全新金库存在首充通胀攻击窗口"
                );
                console.log(
                    unicode"     部署者应先对该金库 seed 存款（份额发死地址）再开放 PrizeVault 存款"
                );
            }
        } else if (aavePoolAddr != address(0) || aTokenAddr != address(0)) {
            if (aavePoolAddr == address(0) || aTokenAddr == address(0)) {
                revert DeployAaveConfigIncomplete(aavePoolAddr, aTokenAddr);
            }
            if (seed > 0 && usdc.balanceOf(deployer) < seed) {
                revert DeploySeedInsufficient(usdc.balanceOf(deployer), seed);
            }
            AaveYieldVault adapter = new AaveYieldVault(
                usdc, IAavePool(aavePoolAddr), IAaveToken(aTokenAddr), "Aave USDC Yield Vault", "aYvUSDC"
            );
            if (seed > 0) {
                // 同一 broadcast 内先于任何外部存款铸出死份额，锚定适配器份额价格
                usdc.forceApprove(address(adapter), seed);
                adapter.deposit(seed, DEAD_ADDRESS);
            } else {
                console.log(unicode"WARN: AAVE_ADAPTER_SEED=0：跳过首充，适配器暴露在通胀攻击窗口下");
            }
            yieldVault = IERC4626(address(adapter));
            yvType = "aave-adapter";
        } else if (isLocal) {
            yieldVault = IERC4626(address(new MockERC4626(usdc)));
            yvType = "mock";
        } else {
            revert DeployYieldSourceRequired(block.chainid);
        }
    }

    /// @dev 向 PrizeVault 直接转账 loose USDC 做实 rounding buffer（方案 A）。
    ///      mock 收益源不取整，无需 buffer 且不破坏本地确定性部署，故跳过。
    ///      buffer 金额由 PRIZE_VAULT_BUFFER 覆盖（默认 5 USDC），设 0 可跳过（需手动补）。
    function _seedVaultBuffer(IERC20 usdc, PrizeVault vault, address deployer, string memory yvType) internal {
        if (keccak256(bytes(yvType)) == keccak256(bytes("mock"))) {
            return;
        }
        uint256 buffer = vm.envOr("PRIZE_VAULT_BUFFER", uint256(DEFAULT_VAULT_BUFFER));
        if (buffer == 0) {
            console.log(
                unicode"INFO: PRIZE_VAULT_BUFFER=0，跳过 PrizeVault rounding buffer 播种（需手动补）"
            );
            return;
        }
        if (usdc.balanceOf(deployer) < buffer) {
            revert DeployVaultBufferInsufficient(usdc.balanceOf(deployer), buffer);
        }
        usdc.safeTransfer(address(vault), buffer);
        console.log("VaultBuffer:", buffer);
    }

    /// @dev 部署 RngRelay（Chainlink VRF v2.5 consumer）。
    ///      本地（31337）：部署 VRFCoordinatorV2_5Mock；RngRelay 的 subId 占位为 0，
    ///        订阅创建/注资/addConsumer 由 deploy-local.sh 用 cast 完成（createSubscription 的
    ///        返回值依赖 blockhash，forge script 在 broadcast 阶段无法可靠捕获，必须链上读取）。
    ///      非本地：必须配置 VRF_COORDINATOR / VRF_KEY_HASH / VRF_SUB_ID，否则 revert。
    ///      注意：非本地链上 addConsumer 需由订阅 owner 在 Chainlink 管理面板操作，
    ///      若部署者即订阅 owner 则本脚本可完成；否则脚本会打印提示。
    function _deployRngRelay(PrizePool prizePool, bool isLocal)
        internal
        returns (RngRelay rngRelay, address vrfCoordinator)
    {
        uint16 requestConfirmations =
            uint16(vm.envOr("VRF_REQUEST_CONFIRMATIONS", uint256(DEFAULT_VRF_REQUEST_CONFIRMATIONS)));
        uint32 callbackGasLimit = uint32(vm.envOr("VRF_CALLBACK_GAS_LIMIT", uint256(DEFAULT_VRF_CALLBACK_GAS_LIMIT)));

        if (isLocal) {
            VRFCoordinatorV2_5Mock vrfMock = new VRFCoordinatorV2_5Mock(0, 1e9, 1e18);
            vrfCoordinator = address(vrfMock);

            // subId 占位为 0；deploy-local.sh 会在部署后用 cast 调用
            // createSubscription / fundSubscriptionWithNative / addConsumer，
            // 再调 RngRelay.setSubId 写入真实 subId。
            rngRelay = new RngRelay(
                address(vrfMock), prizePool, keccak256("local-keyhash"), 0, requestConfirmations, callbackGasLimit
            );

            console.log(
                unicode"INFO: 本地 VRF 订阅将由 deploy-local.sh 用 cast 创建并注入 RngRelay.setSubId"
            );
        } else {
            vrfCoordinator = vm.envOr("VRF_COORDINATOR", address(0));
            bytes32 keyHash = vm.envOr("VRF_KEY_HASH", bytes32(0));
            uint256 subId = vm.envOr("VRF_SUB_ID", uint256(0));

            if (vrfCoordinator == address(0) || keyHash == bytes32(0) || subId == 0) {
                revert DeployVrfConfigRequired(block.chainid);
            }

            rngRelay = new RngRelay(vrfCoordinator, prizePool, keyHash, subId, requestConfirmations, callbackGasLimit);

            console.log(
                unicode"WARN: 请确认 RngRelay 已被添加为 VRF 订阅的 consumer（Chainlink 管理面板或订阅 owner 调 addConsumer）"
            );
            console.log(unicode"      未添加 consumer 将导致 requestDraw revert InvalidConsumer");
        }
    }
}
