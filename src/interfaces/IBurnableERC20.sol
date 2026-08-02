// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Project-token interface required by JACKPOT's verified supply burn.
interface IBurnableERC20 {
    function totalSupply() external view returns (uint256);
    function burn(uint256 amount) external;
}
