// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {PeerFillBridge} from "../../src/bridge/PeerFillBridge.sol";

contract PeerFillBridgeTest is Test {
    PeerFillBridge internal bridge;
    MockERC20 internal token;

    address internal treasury = makeAddr("treasury");
    address internal relayer = makeAddr("relayer");
    address internal user = makeAddr("user");
    address internal filler = makeAddr("filler");
    address internal recipient = makeAddr("recipient");

    uint16 internal constant PROTOCOL_FEE_BPS = 2000; // 20% of fee
    uint16 internal constant BRIDGE_FEE_BPS = 200; // 2% of amountIn

    function setUp() public {
        bridge = new PeerFillBridge(treasury, relayer, PROTOCOL_FEE_BPS, BRIDGE_FEE_BPS);
        token = new MockERC20("MOCK", "MOCK", 18);

        token.mint(user, 1_000_000 ether);
        token.mint(filler, 1_000_000 ether);

        vm.prank(user);
        token.approve(address(bridge), type(uint256).max);
        vm.prank(filler);
        token.approve(address(bridge), type(uint256).max);
    }

    function test_quoteAmountOut() public view {
        (uint256 out, uint256 fee) = bridge.quoteAmountOut(1000 ether, BRIDGE_FEE_BPS);
        assertEq(fee, 20 ether);
        assertEq(out, 980 ether);
    }

    function test_localFillAndClaim_fillerProfits() public {
        uint256 amountIn = 1000 ether;
        (uint256 amountOut, uint256 feeAmount) = bridge.quoteAmountOut(amountIn, BRIDGE_FEE_BPS);
        uint64 deadline = uint64(block.timestamp + 1 days);
        uint64 dest = uint64(block.chainid);
        uint256 nonce = 1;

        bytes32 orderId =
            bridge.orderIdOf(user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce);

        vm.prank(user);
        bridge.createOrder(address(token), amountIn, dest, recipient, deadline, 0, nonce);

        uint256 fillerBefore = token.balanceOf(filler);
        uint256 recipientBefore = token.balanceOf(recipient);
        uint256 treasuryBefore = token.balanceOf(treasury);

        vm.prank(filler);
        bridge.fillAndClaimLocal(
            orderId, user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce
        );

        // user/recipient got amountOut
        assertEq(token.balanceOf(recipient) - recipientBefore, amountOut);

        // protocol cut = 20% of 20 = 4 ether
        uint256 protocolCut = (feeAmount * PROTOCOL_FEE_BPS) / 10_000;
        assertEq(token.balanceOf(treasury) - treasuryBefore, protocolCut);

        // filler spent amountOut, claimed amountIn - protocolCut
        // net = (amountIn - protocolCut) - amountOut = feeAmount - protocolCut
        uint256 fillerNet = token.balanceOf(filler) - fillerBefore;
        assertEq(fillerNet, feeAmount - protocolCut);
        assertEq(fillerNet, 16 ether); // 20 - 4
    }

    function test_crossPath_fillAttestClaim() public {
        // Simulate two deployments as one contract; use fillOrder + attest + claim
        uint256 amountIn = 500 ether;
        (uint256 amountOut, uint256 feeAmount) = bridge.quoteAmountOut(amountIn, BRIDGE_FEE_BPS);
        uint64 deadline = uint64(block.timestamp + 1 days);
        uint64 dest = uint64(block.chainid);
        uint256 nonce = 42;
        uint64 src = 1;

        bytes32 orderId =
            bridge.orderIdOf(user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce);

        vm.prank(user);
        bridge.createOrder(address(token), amountIn, dest, recipient, deadline, BRIDGE_FEE_BPS, nonce);

        vm.prank(filler);
        bridge.fillOrder(
            orderId, user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce, src
        );
        assertTrue(bridge.destFilled(orderId));
        assertEq(bridge.destFiller(orderId), filler);
        assertEq(token.balanceOf(recipient), amountOut);

        vm.prank(relayer);
        bridge.attestFill(orderId, filler);

        uint256 fillerBefore = token.balanceOf(filler);
        vm.prank(filler);
        bridge.claimOrder(orderId);

        uint256 protocolCut = (feeAmount * PROTOCOL_FEE_BPS) / 10_000;
        // filler already spent amountOut on fill; claim returns amountIn - protocolCut
        // net over whole flow from before claim: already paid amountOut, so after claim:
        // we only measure claim delta here
        assertEq(token.balanceOf(filler) - fillerBefore, amountIn - protocolCut);
        assertEq(token.balanceOf(treasury), protocolCut);
    }

    function test_cancelRefunds() public {
        uint256 amountIn = 100 ether;
        (uint256 amountOut,) = bridge.quoteAmountOut(amountIn, BRIDGE_FEE_BPS);
        uint64 deadline = uint64(block.timestamp + 1 days);
        uint64 dest = 999;
        uint256 nonce = 7;

        bytes32 orderId =
            bridge.orderIdOf(user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce);

        vm.prank(user);
        bridge.createOrder(address(token), amountIn, dest, recipient, deadline, 0, nonce);

        uint256 before = token.balanceOf(user);
        vm.prank(user);
        bridge.cancelOrder(orderId);
        assertEq(token.balanceOf(user) - before, amountIn);
    }

    function test_ethLocalFill() public {
        uint256 amountIn = 10 ether;
        (uint256 amountOut, uint256 feeAmount) = bridge.quoteAmountOut(amountIn, BRIDGE_FEE_BPS);
        uint64 deadline = uint64(block.timestamp + 1 days);
        uint64 dest = uint64(block.chainid);
        uint256 nonce = 3;

        vm.deal(user, 100 ether);
        vm.deal(filler, 100 ether);

        bytes32 orderId =
            bridge.orderIdOf(user, address(0), amountIn, amountOut, dest, recipient, deadline, nonce);

        vm.prank(user);
        bridge.createOrder{value: amountIn}(address(0), amountIn, dest, recipient, deadline, 0, nonce);

        uint256 recipBefore = recipient.balance;
        uint256 fillerBefore = filler.balance;
        uint256 treasBefore = treasury.balance;

        vm.prank(filler);
        bridge.fillAndClaimLocal{value: amountOut}(
            orderId, user, address(0), amountIn, amountOut, dest, recipient, deadline, nonce
        );

        assertEq(recipient.balance - recipBefore, amountOut);
        uint256 protocolCut = (feeAmount * PROTOCOL_FEE_BPS) / 10_000;
        assertEq(treasury.balance - treasBefore, protocolCut);
        // filler: -amountOut - gas... use deal snapshot without gas: check net >= fee - protocol - 0.01 eth gas
        int256 net = int256(filler.balance) - int256(fillerBefore);
        // filler received amountIn - protocolCut, paid amountOut
        // net = amountIn - protocolCut - amountOut - gas = feeAmount - protocolCut - gas
        assertGt(net, int256(feeAmount - protocolCut) - 0.05 ether);
    }

    function test_doubleFillReverts() public {
        uint256 amountIn = 50 ether;
        (uint256 amountOut,) = bridge.quoteAmountOut(amountIn, BRIDGE_FEE_BPS);
        uint64 deadline = uint64(block.timestamp + 1 days);
        uint64 dest = uint64(block.chainid);
        uint256 nonce = 9;

        bytes32 orderId =
            bridge.orderIdOf(user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce);

        vm.prank(user);
        bridge.createOrder(address(token), amountIn, dest, recipient, deadline, 0, nonce);

        vm.prank(filler);
        bridge.fillOrder(
            orderId, user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce, 1
        );

        vm.prank(filler);
        vm.expectRevert(PeerFillBridge.AlreadyFilled.selector);
        bridge.fillOrder(
            orderId, user, address(token), amountIn, amountOut, dest, recipient, deadline, nonce, 1
        );
    }
}
