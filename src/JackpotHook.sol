// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "@uniswap/v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta} from "@uniswap/v4-core/src/types/BeforeSwapDelta.sol";
import {SafeCast} from "@uniswap/v4-core/src/libraries/SafeCast.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {IBurnRouter} from "./interfaces/IBurnRouter.sol";
import {IInitializerHook} from "./interfaces/IInitializerHook.sol";
import {PoolCreatorFactory} from "./PoolCreatorFactory.sol";

/// @dev Minimal CCA view surface for `prepareFromInitializer` (no import of full CCA).
interface IAuctionPrepareView {
    function token() external view returns (address);
    function currency() external view returns (address);
    function tokensRecipient() external view returns (address);
    function isGraduated() external view returns (bool);
}

/// @notice Two independent cross-pool games per currency: largest swap and largest v4 donation.
/// @dev Pools must use a zero LP fee. The hook charges its own fee on the
///      unspecified side of each swap and applies the creator/protocol/game waterfall.
///      Protocol share: swap inventory → burnToken (if needed), then transfer to `BURN_SINK` (Pons-style).
/// @dev Uniswap Liquidity Launchpad (CCA/LBP): implements `IInitializerHook` so this hook can be set in
///      `MigratorParameters.poolParameters.hook`. Init is gated to `authorizedInitializer` (LBPStrategy)
///      and/or `poolCreatorFactory`. Creator must be pre-registered via factory or `prepareLauncherCreator`.
contract JackpotHook is IHooks, IInitializerHook {
    using BalanceDeltaLibrary for BalanceDelta;
    using CurrencyLibrary for Currency;
    using SafeCast for uint256;

    uint24 public constant FEE_DENOMINATOR = 1_000_000;
    uint256 public constant SHARE_DENOMINATOR = 100;
    /// @dev Of hook fee: 15 creator + 10 protocol + 5 dev = 30 fixed; remainder 70 → crowns 35/35.
    uint256 public constant CREATOR_SHARE = 15;
    uint256 public constant PROTOCOL_SHARE = 10;
    uint256 public constant DEV_SHARE = 5;
    /// @notice Pons-style sink — protocol inventory is transferred here (not supply-reducing burn()).
    address public constant BURN_SINK = address(0x000000000000000000000000000000000000dEaD);
    uint256 public constant HOOK_FLAGS = Hooks.BEFORE_INITIALIZE_FLAG | Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_DONATE_FLAG
        | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG;

    struct MiniGame {
        uint64 round;
        uint64 deadline;
        uint256 unassigned;
        address leader;
        uint256 highScore;
    }

    IPoolManager public immutable poolManager;
    uint24 public immutable hookFee;
    uint64 public immutable roundDuration;
    /// @notice Protocol sink mint (swap target before transfer to `BURN_SINK`). Mutable via `setBurnToken`.
    address public burnToken;
    IBurnRouter public immutable burnRouter;
    address public immutable burnOperator;
    /// @notice Immutable deployer — permanent 5% of every hook fee (dev share).
    address public immutable dev;
    PoolCreatorFactory public immutable poolCreatorFactory;
    /// @notice LBPStrategy (or other launchpad migrator) allowed to initialize pools.
    /// @dev Must match `IInitializerHook.authorized()` for Uniswap MigratorParams.validateHook.
    ///      RH LBPStrategy v3.1: 0x05d552391067389EE44fec3924157ed33F976000. Zero = factory-only.
    address public immutable authorizedInitializer;
    /// @notice Admin for `setBurnToken` / ownership only — cannot touch games, fees, or crowns.
    address public owner;

    mapping(PoolId poolId => address creator) public pendingPoolCreators;
    mapping(PoolId poolId => address creator) public poolCreators;
    mapping(address currency => MiniGame) public swapGames;
    mapping(address currency => MiniGame) public donationGames;
    mapping(address currency => address receiver) public swapReceivers;
    mapping(address currency => address receiver) public donationReceivers;
    mapping(address currency => mapping(uint64 round => mapping(address player => uint256 amount))) public largestSwaps;
    mapping(address currency => mapping(uint64 round => mapping(address player => uint256 amount))) public
        largestDonations;
    mapping(address currency => uint256 amount) public protocolFees;

    error OnlyPoolManager();
    error InvalidHookAddress();
    error InvalidFee();
    error InvalidDuration();
    error InvalidBurnConfiguration();
    error PoolMustHaveZeroLPFee();
    error InvalidPoolHook();
    error PoolCreatorNotRegistered();
    error PoolCreatorAlreadyFinalized();
    error OnlyCreatorFactory();
    error UnknownPoolCreator();
    error InvalidRecipient();
    error InvalidHookData();
    error OnlyOperator();
    error OnlyOwner();
    error InvalidBurnAmount();
    error InsufficientBurnOutput();
    error BurnRouterOutputMismatch();
    error BurnBalanceMismatch();
    error BurnSinkMismatch();
    error CreditTransferFailed();
    error RoundActive();
    error InvalidOwner();
    error InvalidInitializer(address caller, address expected);
    error LauncherNotConfigured();
    error OnlyLauncherOrOwner();
    error NotAuctionTokensRecipient(address caller, address expected);
    error AuctionNotGraduated();
    error PoolKeyTokenMismatch();

    event PoolCreatorProposed(PoolId indexed poolId, address indexed creator);
    event PoolCreatorRegistered(PoolId indexed poolId, address indexed creator);
    event FeeCollected(
        address indexed currency,
        address indexed player,
        address indexed creator,
        uint256 amount,
        uint256 creatorShare,
        uint256 protocolShare,
        uint256 devShare,
        uint256 swapShare,
        uint256 donationShare
    );
    event SwapLeaderChanged(
        address indexed currency, uint64 indexed round, address indexed player, uint256 score, uint64 deadline
    );
    event DonationScored(address indexed currency, uint64 indexed round, address indexed player, uint256 amount);
    event DonationLeaderChanged(
        address indexed currency, uint64 indexed round, address indexed player, uint256 score, uint64 deadline
    );
    event SwapReceiverChanged(
        address indexed currency, uint64 indexed round, address indexed receiver, uint256 bootstrapCredit
    );
    event DonationReceiverChanged(
        address indexed currency, uint64 indexed round, address indexed receiver, uint256 bootstrapCredit
    );
    event ProtocolFeesBurned(address indexed inputCurrency, uint256 amountIn, uint256 burnAmount);
    event BurnTokenUpdated(address indexed oldToken, address indexed newToken);
    event OwnershipTransferred(address indexed oldOwner, address indexed newOwner);

    constructor(
        IPoolManager manager_,
        uint24 hookFee_,
        uint64 roundDuration_,
        address burnToken_,
        IBurnRouter burnRouter_,
        address burnOperator_,
        address authorizedInitializer_
    ) {
        if (address(manager_) == address(0)) revert OnlyPoolManager();
        // A 100% fee can equal abs(type(int128).min), which cannot be returned as a positive int128 hook delta.
        if (hookFee_ == 0 || hookFee_ >= FEE_DENOMINATOR) revert InvalidFee();
        if (roundDuration_ == 0) revert InvalidDuration();
        if (burnToken_ == address(0) || address(burnRouter_) == address(0) || burnOperator_ == address(0)) {
            revert InvalidBurnConfiguration();
        }
        if (uint160(address(this)) & Hooks.ALL_HOOK_MASK != HOOK_FLAGS) revert InvalidHookAddress();
        poolManager = manager_;
        hookFee = hookFee_;
        roundDuration = roundDuration_;
        burnToken = burnToken_;
        burnRouter = burnRouter_;
        burnOperator = burnOperator_;
        authorizedInitializer = authorizedInitializer_;
        // Use burnOperator (not msg.sender): CREATE2 factory deploys set msg.sender to the proxy.
        dev = burnOperator_;
        owner = burnOperator_;
        poolCreatorFactory = new PoolCreatorFactory(manager_, address(this));
        emit OwnershipTransferred(address(0), burnOperator_);
        emit BurnTokenUpdated(address(0), burnToken_);
    }

    /// @inheritdoc IInitializerHook
    function authorized() external view returns (address) {
        return authorizedInitializer;
    }

    /// @notice ERC-165 for Uniswap MigratorParams.validateHook (IInitializerHook + IERC165).
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        // type(IInitializerHook).interfaceId == authorized() selector
        return interfaceId == type(IInitializerHook).interfaceId || interfaceId == 0x01ffc9a7;
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert OnlyPoolManager();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    /// @notice Point protocol sink mint at a new token (e.g. a new Pons launch).
    /// @dev Does not migrate `protocolFees` already accrued under the old mint — sink those first if possible.
    function setBurnToken(address newToken) external onlyOwner {
        if (newToken == address(0) || newToken == BURN_SINK) revert InvalidBurnConfiguration();
        address old = burnToken;
        if (newToken == old) return;
        burnToken = newToken;
        emit BurnTokenUpdated(old, newToken);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidOwner();
        address old = owner;
        owner = newOwner;
        emit OwnershipTransferred(old, newOwner);
    }

    /// @notice Prepares creator state for an atomic initialization by this hook's immutable factory.
    function preparePoolCreator(PoolKey calldata key, address creator) external {
        if (msg.sender != address(poolCreatorFactory)) revert OnlyCreatorFactory();
        _proposeCreator(key, creator);
    }

    /// @notice Pre-register pool creator for Uniswap LBPStrategy / launchpad migration.
    /// @dev Call before `LBPStrategy.migrate` with the exact post-auction PoolKey (fee MUST be 0).
    ///      Callable by: owner, authorizedInitializer (LBP), or `creator` themselves (self-register).
    ///      Prefer `prepareFromInitializer` for CCA launches (binds to auction tokensRecipient).
    function prepareLauncherCreator(PoolKey calldata key, address creator) external {
        if (authorizedInitializer == address(0)) revert LauncherNotConfigured();
        if (msg.sender != owner && msg.sender != authorizedInitializer && msg.sender != creator) {
            revert OnlyLauncherOrOwner();
        }
        _proposeCreator(key, creator);
    }

    /// @notice CCA self-serve prepare: auction `tokensRecipient` registers as Jackpot creator, then anyone can `LBP.migrate`.
    /// @dev Prevents grief: only the launch's tokensRecipient (or owner / LBP) can bind creator for this pool key.
    ///      Verifies PoolKey currencies match initializer token/currency and auction is graduated.
    function prepareFromInitializer(PoolKey calldata key, address initializer) external {
        if (authorizedInitializer == address(0)) revert LauncherNotConfigured();
        if (initializer == address(0)) revert InvalidRecipient();

        address tok = IAuctionPrepareView(initializer).token();
        address cur = IAuctionPrepareView(initializer).currency();
        address tokensRecipient = IAuctionPrepareView(initializer).tokensRecipient();
        if (!IAuctionPrepareView(initializer).isGraduated()) revert AuctionNotGraduated();

        // v4 currency order = address order
        address c0 = cur < tok ? cur : tok;
        address c1 = cur < tok ? tok : cur;
        if (Currency.unwrap(key.currency0) != c0 || Currency.unwrap(key.currency1) != c1) {
            revert PoolKeyTokenMismatch();
        }

        if (msg.sender != tokensRecipient && msg.sender != owner && msg.sender != authorizedInitializer) {
            revert NotAuctionTokensRecipient(msg.sender, tokensRecipient);
        }

        // Permanent creator fee earner = launch tokensRecipient (the creator wallet we set at distribute).
        _proposeCreator(key, tokensRecipient);
    }

    function _proposeCreator(PoolKey calldata key, address creator) internal {
        if (address(key.hooks) != address(this)) revert InvalidPoolHook();
        if (key.fee != 0) revert PoolMustHaveZeroLPFee();
        if (creator == address(0)) revert InvalidRecipient();
        PoolId poolId = key.toId();
        if (poolCreators[poolId] != address(0) || pendingPoolCreators[poolId] != address(0)) {
            revert PoolCreatorAlreadyFinalized();
        }
        pendingPoolCreators[poolId] = creator;
        emit PoolCreatorProposed(poolId, creator);
    }

    /// @notice Gate pool init: factory path OR authorized launchpad strategy (LBPStrategy).
    /// @dev `sender` is the address that called `PoolManager.initialize` (factory or strategy).
    function beforeInitialize(address sender, PoolKey calldata key, uint160)
        external
        onlyPoolManager
        returns (bytes4)
    {
        if (address(key.hooks) != address(this)) revert InvalidPoolHook();
        if (key.fee != 0) revert PoolMustHaveZeroLPFee();
        PoolId poolId = key.toId();
        address creator = pendingPoolCreators[poolId];
        if (creator == address(0)) revert PoolCreatorNotRegistered();

        bool fromFactory = sender == address(poolCreatorFactory);
        bool fromLauncher = authorizedInitializer != address(0) && sender == authorizedInitializer;
        if (!fromFactory && !fromLauncher) {
            revert InvalidInitializer(sender, authorizedInitializer);
        }

        poolCreators[poolId] = creator;
        delete pendingPoolCreators[poolId];
        emit PoolCreatorRegistered(poolId, creator);
        return IHooks.beforeInitialize.selector;
    }

    function afterSwap(
        address sender,
        PoolKey calldata key,
        IPoolManager.SwapParams calldata params,
        BalanceDelta delta,
        bytes calldata hookData
    ) external onlyPoolManager returns (bytes4, int128) {
        address player = _player(sender, hookData);
        uint256 amount0 = _abs(delta.amount0());
        uint256 amount1 = _abs(delta.amount1());

        _scoreSwap(Currency.unwrap(key.currency0), player, amount0);
        _scoreSwap(Currency.unwrap(key.currency1), player, amount1);

        uint256 feeAmount = _collectSwapFee(key, params, amount0, amount1, player);
        return (IHooks.afterSwap.selector, feeAmount.toInt128());
    }

    function _collectSwapFee(
        PoolKey calldata key,
        IPoolManager.SwapParams calldata params,
        uint256 amount0,
        uint256 amount1,
        address player
    ) internal returns (uint256 feeAmount) {
        bool specifiedIs0 = params.zeroForOne == (params.amountSpecified < 0);
        Currency feeCurrency = specifiedIs0 ? key.currency1 : key.currency0;
        uint256 unspecifiedAmount = specifiedIs0 ? amount1 : amount0;
        feeAmount = unspecifiedAmount * hookFee / FEE_DENOMINATOR;
        if (feeAmount == 0) return 0;

        address creator = poolCreators[key.toId()];
        if (creator == address(0)) revert UnknownPoolCreator();
        _allocateSwapFee(feeCurrency, player, creator, feeAmount);
    }

    function _allocateSwapFee(Currency feeCurrency, address player, address creator, uint256 feeAmount) internal {
        address currency = Currency.unwrap(feeCurrency);
        uint256 creatorAmount = feeAmount * CREATOR_SHARE / SHARE_DENOMINATOR;
        uint256 protocolAmount = feeAmount * PROTOCOL_SHARE / SHARE_DENOMINATOR;
        uint256 devAmount = feeAmount * DEV_SHARE / SHARE_DENOMINATOR;
        // remainder → crowns (35/35 when shares are 15/10/5)
        uint256 gameAmount = feeAmount - creatorAmount - protocolAmount - devAmount;
        uint256 swapAmount = gameAmount / 2;
        uint256 donationAmount = gameAmount - swapAmount;

        protocolFees[currency] += protocolAmount;

        MiniGame storage swapGame = _prepareSwap(currency);
        MiniGame storage donationGame = _prepareDonation(currency);
        _creditReceiver(feeCurrency, creator, creatorAmount);
        _creditReceiver(feeCurrency, dev, devAmount);
        _creditGame(feeCurrency, swapGame, swapReceivers[currency], swapAmount);
        _creditGame(feeCurrency, donationGame, donationReceivers[currency], donationAmount);
        poolManager.take(feeCurrency, address(this), protocolAmount);
        emit FeeCollected(
            currency,
            player,
            creator,
            feeAmount,
            creatorAmount,
            protocolAmount,
            devAmount,
            swapAmount,
            donationAmount
        );
    }

    /// @notice Scores a native v4 donation after PoolManager distributes it to in-range LPs.
    function afterDonate(
        address sender,
        PoolKey calldata key,
        uint256 amount0,
        uint256 amount1,
        bytes calldata hookData
    ) external onlyPoolManager returns (bytes4) {
        address player = _player(sender, hookData);
        _scoreDonation(Currency.unwrap(key.currency0), player, amount0);
        _scoreDonation(Currency.unwrap(key.currency1), player, amount1);
        return IHooks.afterDonate.selector;
    }

    function settleSwap(address currency) external {
        MiniGame storage game = swapGames[currency];
        if (game.deadline == 0 || block.timestamp < game.deadline) revert RoundActive();
        _settleSwap(currency, game);
    }

    function settleDonation(address currency) external {
        MiniGame storage game = donationGames[currency];
        if (game.deadline == 0 || block.timestamp < game.deadline) revert RoundActive();
        _settleDonation(currency, game);
    }

    /// @notice Converts reserved protocol fees into `burnToken` (swap if needed), then transfers to `BURN_SINK`.
    /// @dev Pons-style sink: no `burn(uint256)` / supply reduction required. Operator supplies route + slippage.
    function burnProtocolFees(address inputCurrency, uint256 amount, uint256 minAmountOut, bytes calldata routeData)
        external
        returns (uint256 burnAmount)
    {
        if (msg.sender != burnOperator) revert OnlyOperator();
        uint256 available = protocolFees[inputCurrency];
        if (amount == 0) amount = available;
        if (amount == 0 || amount > available) revert InvalidBurnAmount();
        protocolFees[inputCurrency] = available - amount;

        address token = burnToken;
        if (inputCurrency == token) {
            if (amount < minAmountOut) revert InsufficientBurnOutput();
            burnAmount = amount;
        } else {
            Currency input = Currency.wrap(inputCurrency);
            Currency output = Currency.wrap(token);
            uint256 balanceBefore = output.balanceOfSelf();
            if (!input.isAddressZero()) input.transfer(address(burnRouter), amount);
            uint256 reported = burnRouter.swapToBurnToken{value: input.isAddressZero() ? amount : 0}(
                inputCurrency, token, amount, minAmountOut, routeData, address(this)
            );
            burnAmount = output.balanceOfSelf() - balanceBefore;
            if (burnAmount < minAmountOut) revert InsufficientBurnOutput();
            if (reported != burnAmount) revert BurnRouterOutputMismatch();
        }

        // swap → xfer dead (Pons-style circulating burn)
        Currency sinkToken = Currency.wrap(token);
        uint256 balBefore = sinkToken.balanceOfSelf();
        if (balBefore < burnAmount) revert BurnBalanceMismatch();
        uint256 deadBefore = sinkToken.balanceOf(BURN_SINK);
        sinkToken.transfer(BURN_SINK, burnAmount);
        if (balBefore - sinkToken.balanceOfSelf() != burnAmount) revert BurnBalanceMismatch();
        if (sinkToken.balanceOf(BURN_SINK) - deadBefore != burnAmount) revert BurnSinkMismatch();
        emit ProtocolFeesBurned(inputCurrency, amount, burnAmount);
    }

    function _scoreSwap(address currency, address player, uint256 amount) internal {
        if (amount == 0) return;
        MiniGame storage game = _prepareSwap(currency);
        if (amount > largestSwaps[currency][game.round][player]) {
            largestSwaps[currency][game.round][player] = amount;
        }
        if (amount > game.highScore) {
            game.highScore = amount;
            game.leader = player;
            game.deadline = uint64(block.timestamp) + roundDuration;
            emit SwapLeaderChanged(currency, game.round, player, amount, game.deadline);
        }
    }

    function _scoreDonation(address currency, address player, uint256 amount) internal {
        if (amount == 0) return;
        MiniGame storage game = _prepareDonation(currency);
        if (amount > largestDonations[currency][game.round][player]) {
            largestDonations[currency][game.round][player] = amount;
        }
        emit DonationScored(currency, game.round, player, amount);
        if (amount > game.highScore) {
            game.highScore = amount;
            game.leader = player;
            game.deadline = uint64(block.timestamp) + roundDuration;
            emit DonationLeaderChanged(currency, game.round, player, amount, game.deadline);
        }
    }

    function _prepareSwap(address currency) internal returns (MiniGame storage game) {
        game = swapGames[currency];
        if (game.round == 0) game.round = 1;
        if (game.deadline != 0 && block.timestamp >= game.deadline) _settleSwap(currency, game);
    }

    function _prepareDonation(address currency) internal returns (MiniGame storage game) {
        game = donationGames[currency];
        if (game.round == 0) game.round = 1;
        if (game.deadline != 0 && block.timestamp >= game.deadline) _settleDonation(currency, game);
    }

    function _settleSwap(address currency, MiniGame storage game) internal {
        uint64 oldRound = game.round;
        address winner = game.leader;
        uint256 bootstrapCredit = game.unassigned;
        swapReceivers[currency] = winner;
        game.round = oldRound + 1;
        game.deadline = 0;
        game.unassigned = 0;
        game.leader = address(0);
        game.highScore = 0;
        if (bootstrapCredit != 0 && !poolManager.transfer(winner, Currency.wrap(currency).toId(), bootstrapCredit)) {
            revert CreditTransferFailed();
        }
        emit SwapReceiverChanged(currency, oldRound, winner, bootstrapCredit);
    }

    function _settleDonation(address currency, MiniGame storage game) internal {
        uint64 oldRound = game.round;
        address winner = game.leader;
        uint256 bootstrapCredit = game.unassigned;
        donationReceivers[currency] = winner;
        game.round = oldRound + 1;
        game.deadline = 0;
        game.unassigned = 0;
        game.leader = address(0);
        game.highScore = 0;
        if (bootstrapCredit != 0 && !poolManager.transfer(winner, Currency.wrap(currency).toId(), bootstrapCredit)) {
            revert CreditTransferFailed();
        }
        emit DonationReceiverChanged(currency, oldRound, winner, bootstrapCredit);
    }

    function _creditGame(Currency currency, MiniGame storage game, address receiver, uint256 amount) internal {
        if (receiver == address(0)) {
            receiver = address(this);
            game.unassigned += amount;
        }
        _creditReceiver(currency, receiver, amount);
    }

    function _creditReceiver(Currency currency, address receiver, uint256 amount) internal {
        if (amount != 0) poolManager.mint(receiver, currency.toId(), amount);
    }

    function _player(address sender, bytes calldata hookData) internal pure returns (address player) {
        if (hookData.length == 0) player = sender;
        else if (hookData.length == 20) player = address(bytes20(hookData));
        else if (hookData.length == 32) player = abi.decode(hookData, (address));
        else revert InvalidHookData();
        if (player == address(0)) revert InvalidRecipient();
    }

    function _abs(int128 value) internal pure returns (uint256) {
        int256 wide = int256(value);
        return uint256(wide < 0 ? -wide : wide);
    }

    receive() external payable {}

    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure returns (bytes4) {
        revert();
    }

    function beforeAddLiquidity(address, PoolKey calldata, IPoolManager.ModifyLiquidityParams calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        revert();
    }

    function afterAddLiquidity(
        address,
        PoolKey calldata,
        IPoolManager.ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert();
    }

    function beforeRemoveLiquidity(
        address,
        PoolKey calldata,
        IPoolManager.ModifyLiquidityParams calldata,
        bytes calldata
    ) external pure returns (bytes4) {
        revert();
    }

    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        IPoolManager.ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external pure returns (bytes4, BalanceDelta) {
        revert();
    }

    function beforeSwap(address, PoolKey calldata, IPoolManager.SwapParams calldata, bytes calldata)
        external
        pure
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        revert();
    }

    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        revert();
    }
}
