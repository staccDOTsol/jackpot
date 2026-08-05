// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title PeerFillBridge — P2P order-book bridge (Moose-style fill market)
/// @notice Bridgers escrow on source. Fillers deliver on dest for a fee cut.
///         Relayer attests the fill; filler claims escrow on source.
/// @dev v1 model A: user paid from filler inventory; fee = amountIn - amountOut;
///      protocol takes `protocolFeeBps` of that fee; filler keeps the rest.
///      Deploy the same bytecode on every supported chain. Cross-chain messaging
///      is external (relayer); this contract only stores + settles.
contract PeerFillBridge {
    // ─── types ───────────────────────────────────────────────────────────

    enum Status {
        None,
        Open, // escrowed on source, awaiting fill
        Filled, // reserved
        Attested, // relayer confirmed fill (source chain)
        Claimed, // filler took escrow (source)
        Cancelled
    }

    /// @dev Source-chain order (escrow lives here).
    struct Order {
        address user;
        address token; // address(0) = native ETH
        uint256 amountIn;
        uint256 amountOut; // what recipient must receive on dest
        uint256 feeAmount; // amountIn - amountOut
        uint64 destChainId;
        address recipient;
        uint64 deadline;
        Status status;
        address filler; // set on attest
    }

    // ─── admin ───────────────────────────────────────────────────────────

    address public owner;
    /// @notice Attests dest fills so fillers can claim source escrow.
    address public relayer;
    /// @notice Protocol rake destination.
    address public treasury;
    /// @notice Share of bridge fee taken by protocol (of feeAmount). e.g. 2000 = 20% of fee.
    uint16 public protocolFeeBps;
    /// @notice Default bridge fee charged to bridger. e.g. 200 = 2% of amountIn.
    uint16 public defaultBridgeFeeBps;

    uint16 public constant BPS = 10_000;

    // ─── state ───────────────────────────────────────────────────────────

    mapping(bytes32 => Order) public orders;
    /// @dev Dest-chain: orderId already filled (prevent double-pay).
    mapping(bytes32 => bool) public destFilled;
    /// @dev Dest-chain: who filled.
    mapping(bytes32 => address) public destFiller;

    // ─── events ──────────────────────────────────────────────────────────

    event OrderCreated(
        bytes32 indexed orderId,
        address indexed user,
        address token,
        uint256 amountIn,
        uint256 amountOut,
        uint256 feeAmount,
        uint64 destChainId,
        address recipient,
        uint64 deadline
    );
    event OrderCancelled(bytes32 indexed orderId);
    event OrderFilledDest(
        bytes32 indexed orderId,
        address indexed filler,
        address token,
        uint256 amountOut,
        address recipient,
        uint64 srcChainId
    );
    event OrderAttested(bytes32 indexed orderId, address indexed filler);
    event OrderClaimed(
        bytes32 indexed orderId, address indexed filler, uint256 fillerPayout, uint256 protocolCut
    );
    event RelayerUpdated(address relayer);
    event TreasuryUpdated(address treasury);
    event FeesUpdated(uint16 protocolFeeBps, uint16 defaultBridgeFeeBps);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ─── errors ──────────────────────────────────────────────────────────

    error OnlyOwner();
    error OnlyRelayer();
    error OnlyOrderUser();
    error OnlyFiller();
    error InvalidAmount();
    error InvalidFee();
    error InvalidRecipient();
    error InvalidDeadline();
    error BadStatus();
    error Expired();
    error OrderExists();
    error AlreadyFilled();
    error TransferFailed();
    error BadToken();
    error BadChain();
    error BadOrderId();

    // ─── constructor ─────────────────────────────────────────────────────

    constructor(address treasury_, address relayer_, uint16 protocolFeeBps_, uint16 defaultBridgeFeeBps_) {
        if (treasury_ == address(0) || relayer_ == address(0)) revert InvalidRecipient();
        if (protocolFeeBps_ > BPS || defaultBridgeFeeBps_ == 0 || defaultBridgeFeeBps_ >= BPS) {
            revert InvalidFee();
        }
        owner = msg.sender;
        treasury = treasury_;
        relayer = relayer_;
        protocolFeeBps = protocolFeeBps_;
        defaultBridgeFeeBps = defaultBridgeFeeBps_;
    }

    // ─── admin ───────────────────────────────────────────────────────────

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    function setRelayer(address r) external onlyOwner {
        if (r == address(0)) revert InvalidRecipient();
        relayer = r;
        emit RelayerUpdated(r);
    }

    function setTreasury(address t) external onlyOwner {
        if (t == address(0)) revert InvalidRecipient();
        treasury = t;
        emit TreasuryUpdated(t);
    }

    function setFees(uint16 protocolFeeBps_, uint16 defaultBridgeFeeBps_) external onlyOwner {
        if (protocolFeeBps_ > BPS || defaultBridgeFeeBps_ == 0 || defaultBridgeFeeBps_ >= BPS) {
            revert InvalidFee();
        }
        protocolFeeBps = protocolFeeBps_;
        defaultBridgeFeeBps = defaultBridgeFeeBps_;
        emit FeesUpdated(protocolFeeBps_, defaultBridgeFeeBps_);
    }

    function transferOwnership(address n) external onlyOwner {
        if (n == address(0)) revert InvalidRecipient();
        address prev = owner;
        owner = n;
        emit OwnershipTransferred(prev, n);
    }

    // ─── views ───────────────────────────────────────────────────────────

    /// @notice Deterministic order id from source-chain parameters (portable across chains).
    function orderIdOf(
        address user,
        address token,
        uint256 amountIn,
        uint256 amountOut,
        uint64 destChainId,
        address recipient,
        uint64 deadline,
        uint256 nonce
    ) public pure returns (bytes32) {
        return keccak256(
            abi.encode(user, token, amountIn, amountOut, destChainId, recipient, deadline, nonce)
        );
    }

    function quoteAmountOut(uint256 amountIn, uint16 bridgeFeeBps)
        public
        pure
        returns (uint256 amountOut, uint256 feeAmount)
    {
        if (amountIn == 0) revert InvalidAmount();
        if (bridgeFeeBps == 0 || bridgeFeeBps >= BPS) revert InvalidFee();
        feeAmount = (amountIn * bridgeFeeBps) / BPS;
        if (feeAmount == 0) feeAmount = 1;
        amountOut = amountIn - feeAmount;
    }

    // ─── source: create / cancel ─────────────────────────────────────────

    /// @notice Escrow `amountIn` on this chain; open a fillable order for `destChainId`.
    /// @param bridgeFeeBps 0 = use defaultBridgeFeeBps
    /// @param nonce Caller-chosen uniqueness (wallet counter).
    function createOrder(
        address token,
        uint256 amountIn,
        uint64 destChainId,
        address recipient,
        uint64 deadline,
        uint16 bridgeFeeBps,
        uint256 nonce
    ) external payable returns (bytes32 orderId) {
        if (amountIn == 0) revert InvalidAmount();
        if (recipient == address(0)) revert InvalidRecipient();
        if (deadline <= block.timestamp) revert InvalidDeadline();

        uint16 feeBps = bridgeFeeBps == 0 ? defaultBridgeFeeBps : bridgeFeeBps;
        (uint256 amountOut, uint256 feeAmount) = quoteAmountOut(amountIn, feeBps);

        orderId = orderIdOf(msg.sender, token, amountIn, amountOut, destChainId, recipient, deadline, nonce);
        if (orders[orderId].status != Status.None) revert OrderExists();

        _pull(token, msg.sender, amountIn);

        orders[orderId] = Order({
            user: msg.sender,
            token: token,
            amountIn: amountIn,
            amountOut: amountOut,
            feeAmount: feeAmount,
            destChainId: destChainId,
            recipient: recipient,
            deadline: deadline,
            status: Status.Open,
            filler: address(0)
        });

        emit OrderCreated(
            orderId, msg.sender, token, amountIn, amountOut, feeAmount, destChainId, recipient, deadline
        );
    }

    /// @notice Bridger cancels an open order and refunds escrow.
    function cancelOrder(bytes32 orderId) external {
        Order storage o = orders[orderId];
        if (o.status != Status.Open) revert BadStatus();
        if (msg.sender != o.user) revert OnlyOrderUser();
        o.status = Status.Cancelled;
        _push(o.token, o.user, o.amountIn);
        emit OrderCancelled(orderId);
    }

    // ─── dest: fill ──────────────────────────────────────────────────────

    /// @notice Filler delivers `amountOut` of `token` to `recipient` on THIS chain.
    /// @dev Params must hash to the source orderId. Records dest fill; source escrow untouched.
    function fillOrder(
        bytes32 orderId,
        address user,
        address token,
        uint256 amountIn,
        uint256 amountOut,
        uint64 destChainId,
        address recipient,
        uint64 deadline,
        uint256 nonce,
        uint64 srcChainId
    ) external payable {
        if (destChainId != uint64(block.chainid)) revert BadChain();
        if (block.timestamp > deadline) revert Expired();
        if (destFilled[orderId]) revert AlreadyFilled();

        bytes32 expected =
            orderIdOf(user, token, amountIn, amountOut, destChainId, recipient, deadline, nonce);
        if (expected != orderId) revert BadOrderId();

        // amountIn only binds the hash (source escrow size)
        if (amountIn <= amountOut) revert InvalidAmount();

        _pull(token, msg.sender, amountOut);
        _push(token, recipient, amountOut);

        destFilled[orderId] = true;
        destFiller[orderId] = msg.sender;

        emit OrderFilledDest(orderId, msg.sender, token, amountOut, recipient, srcChainId);
    }

    // ─── source: attest + claim ──────────────────────────────────────────

    /// @notice Relayer confirms a dest fill so the filler can claim source escrow.
    function attestFill(bytes32 orderId, address filler) external {
        if (msg.sender != relayer) revert OnlyRelayer();
        if (filler == address(0)) revert InvalidRecipient();
        Order storage o = orders[orderId];
        if (o.status != Status.Open) revert BadStatus();
        o.status = Status.Attested;
        o.filler = filler;
        emit OrderAttested(orderId, filler);
    }

    /// @notice Filler claims escrow after attest. Protocol takes `protocolFeeBps` of feeAmount.
    function claimOrder(bytes32 orderId) external {
        Order storage o = orders[orderId];
        if (o.status != Status.Attested) revert BadStatus();
        if (msg.sender != o.filler) revert OnlyFiller();

        o.status = Status.Claimed;

        uint256 protocolCut = (o.feeAmount * protocolFeeBps) / BPS;
        uint256 fillerPayout = o.amountIn - protocolCut;

        if (protocolCut > 0) _push(o.token, treasury, protocolCut);
        _push(o.token, o.filler, fillerPayout);

        emit OrderClaimed(orderId, o.filler, fillerPayout, protocolCut);
    }

    /// @notice Same-chain demo: fill + auto-claim when dest == this chain.
    function fillAndClaimLocal(
        bytes32 orderId,
        address user,
        address token,
        uint256 amountIn,
        uint256 amountOut,
        uint64 destChainId,
        address recipient,
        uint64 deadline,
        uint256 nonce
    ) external payable {
        if (destChainId != uint64(block.chainid)) revert BadChain();
        Order storage o = orders[orderId];
        if (o.status != Status.Open) revert BadStatus();
        if (block.timestamp > deadline) revert Expired();

        bytes32 expected =
            orderIdOf(user, token, amountIn, amountOut, destChainId, recipient, deadline, nonce);
        if (expected != orderId) revert BadOrderId();
        if (
            o.user != user || o.token != token || o.amountIn != amountIn || o.amountOut != amountOut
                || o.recipient != recipient
        ) {
            revert BadStatus();
        }

        _pull(token, msg.sender, amountOut);
        _push(token, recipient, amountOut);

        destFilled[orderId] = true;
        destFiller[orderId] = msg.sender;
        emit OrderFilledDest(orderId, msg.sender, token, amountOut, recipient, uint64(block.chainid));

        o.status = Status.Claimed;
        o.filler = msg.sender;
        emit OrderAttested(orderId, msg.sender);

        uint256 protocolCut = (o.feeAmount * protocolFeeBps) / BPS;
        uint256 fillerPayout = o.amountIn - protocolCut;
        if (protocolCut > 0) _push(o.token, treasury, protocolCut);
        _push(o.token, msg.sender, fillerPayout);
        emit OrderClaimed(orderId, msg.sender, fillerPayout, protocolCut);
    }

    // ─── transfers ───────────────────────────────────────────────────────

    function _pull(address token, address from, uint256 amount) internal {
        if (amount == 0) revert InvalidAmount();
        if (token == address(0)) {
            if (msg.value != amount) revert InvalidAmount();
            return;
        }
        if (msg.value != 0) revert BadToken();
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", from, address(this), amount)
        );
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _push(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        if (token == address(0)) {
            (bool sent,) = to.call{value: amount}("");
            if (!sent) revert TransferFailed();
            return;
        }
        (bool ok, bytes memory data) =
            token.call(abi.encodeWithSignature("transfer(address,uint256)", to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    receive() external payable {}
}
