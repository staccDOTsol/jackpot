// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

contract BurnableMockERC20 is MockERC20 {
    constructor() MockERC20("Burnable Test Token", "BURN", 18) {}

    function burn(uint256 amount) external virtual {
        _burn(msg.sender, amount);
    }
}
