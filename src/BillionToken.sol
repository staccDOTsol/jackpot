// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Minimal 18-decimal ERC-20 with a fixed 1,000,000,000-token supply
///         minted to the deployer, plus a supply-reducing burn (so it can also
///         serve as a JACKPOT project token). Image/metadata live off-chain in
///         the launchpad UI — ERC-20 carries only name/symbol on-chain.
contract BillionToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, address mintTo) {
        name = name_;
        symbol = symbol_;
        totalSupply = 1_000_000_000 * 1e18;
        balanceOf[mintTo] = totalSupply;
        emit Transfer(address(0), mintTo, totalSupply);
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external returns (bool) {
        return _transfer(msg.sender, to, value);
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - value;
        return _transfer(from, to, value);
    }

    function burn(uint256 value) external {
        balanceOf[msg.sender] -= value;
        totalSupply -= value;
        emit Transfer(msg.sender, address(0), value);
    }

    function _transfer(address from, address to, uint256 value) internal returns (bool) {
        balanceOf[from] -= value;
        unchecked {
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
        return true;
    }
}
