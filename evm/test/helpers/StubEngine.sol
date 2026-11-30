// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @dev What one {Step} of a {StubEngine} program does. Every step leaves an output, and a program
///      answers with its last step's.
enum Do {
    /// Call `target` with `value` and `data`. A revert ends the program with the same data.
    CALL,
    /// The same call, but a revert is ignored and the program goes on.
    TRY_CALL,
    /// Delegatecall `target` with `data`. A revert ends the program with the same data.
    DELEGATECALL,
    /// Run the program in `data` read-only, through {StubEngine}'s relay and the host's `eval`.
    EVAL,
    /// Store `value` at storage slot `key`.
    SSTORE,
    /// Answer storage slot `key`.
    SLOAD,
    /// Store `value` at transient slot `key`.
    TSTORE,
    /// Answer transient slot `key`.
    TLOAD,
    /// Emit `data` as a log with no topics.
    LOG,
    /// Create a contract from the init code in `data`, and answer its address.
    CREATE,
    /// Answer the account the program runs as.
    THIS,
    /// Answer the program's `msg.sender`.
    CALLER,
    /// Answer the program's `msg.value`.
    VALUE,
    /// Answer the balance of the account the program runs as.
    BALANCE,
    /// Answer `value`.
    WORD,
    /// Call `target` with `data` followed by the ABI-encoded `msg.sender` and `value`.
    CALL_WITH_CALLER,
    /// Answer the calldata after the program: the `abi.encode(caller, value, data)` the Router
    /// appends for a Pot handler.
    ARGS
}

/// @dev One step of a {StubEngine} program. Each {Do} says which fields it reads.
struct Step {
    Do op;
    address target;
    bytes32 key;
    uint256 value;
    bytes data;
}

/// @notice A stand-in engine for the Kitchen and Router suites. A Pot names an engine per cook and
///         delegatecalls it with the program as the entire calldata. This one keeps that interface
///         and nothing else of a real engine: its program is `abi.encode(Step[])`, each step a
///         plain EVM action taken as the Pot.
/// @dev The second half of the interface is the read-only path. Called at its own address rather
///      than delegatecalled, an engine hands the program back to its caller's `eval`, and the
///      caller, a Pot, delegatecalls it into the same engine. {Do.EVAL} takes that path with a
///      STATICCALL, so the inner program runs as the Pot and cannot write.
contract StubEngine {
    address private immutable SELF = address(this);

    fallback() external payable {
        bytes memory out;
        if (address(this) == SELF) {
            bool ok;
            (ok, out) = msg.sender.staticcall(abi.encodeWithSignature("eval(bytes)", msg.data));
            if (!ok) {
                _revert(out);
            }
        } else {
            Step[] memory steps = abi.decode(msg.data, (Step[]));
            // The program is canonical `abi.encode(Step[])`, so re-encoding finds where it ends.
            uint256 programLength = abi.encode(steps).length;
            for (uint256 i; i < steps.length; ++i) {
                out = steps[i].op == Do.ARGS ? _args(programLength) : _run(steps[i]);
            }
        }
        assembly {
            return(add(out, 0x20), mload(out))
        }
    }

    function _run(
        Step memory step
    ) private returns (bytes memory out) {
        Do op = step.op;
        bool ok = true;
        if (op == Do.CALL || op == Do.TRY_CALL) {
            (ok, out) = step.target.call{ value: step.value }(step.data);
            ok = ok || op == Do.TRY_CALL;
        } else if (op == Do.CALL_WITH_CALLER) {
            (ok, out) = step.target.call(bytes.concat(step.data, abi.encode(msg.sender, step.value)));
        } else if (op == Do.DELEGATECALL) {
            (ok, out) = step.target.delegatecall(step.data);
        } else if (op == Do.EVAL) {
            (ok, out) = SELF.staticcall(step.data);
        } else if (op == Do.SSTORE || op == Do.TSTORE) {
            bytes32 key = step.key;
            uint256 value = step.value;
            if (op == Do.SSTORE) {
                assembly {
                    sstore(key, value)
                }
            } else {
                assembly {
                    tstore(key, value)
                }
            }
        } else if (op == Do.SLOAD || op == Do.TLOAD) {
            bytes32 key = step.key;
            uint256 value;
            if (op == Do.SLOAD) {
                assembly {
                    value := sload(key)
                }
            } else {
                assembly {
                    value := tload(key)
                }
            }
            out = abi.encode(value);
        } else if (op == Do.LOG) {
            bytes memory data = step.data;
            assembly {
                log0(add(data, 0x20), mload(data))
            }
        } else if (op == Do.CREATE) {
            bytes memory initCode = step.data;
            address created;
            assembly {
                created := create(0, add(initCode, 0x20), mload(initCode))
            }
            ok = created != address(0);
            out = ok ? abi.encode(created) : bytes("");
        } else if (op == Do.THIS) {
            out = abi.encode(address(this));
        } else if (op == Do.CALLER) {
            out = abi.encode(msg.sender);
        } else if (op == Do.VALUE) {
            out = abi.encode(msg.value);
        } else if (op == Do.BALANCE) {
            out = abi.encode(address(this).balance);
        } else {
            out = abi.encode(step.value);
        }
        if (!ok) {
            _revert(out);
        }
    }

    /// @dev The calldata from `from` on: whatever followed the program.
    function _args(
        uint256 from
    ) private pure returns (bytes memory) {
        return msg.data[from:];
    }

    function _revert(
        bytes memory reason
    ) private pure {
        assembly {
            revert(add(reason, 0x20), mload(reason))
        }
    }
}

/// @notice Builds {StubEngine} programs.
library Program {
    /// @dev A program of no steps, which answers nothing.
    function none() internal pure returns (bytes memory) {
        return abi.encode(new Step[](0));
    }

    /// @dev A program of one step.
    function build(
        Step memory step
    ) internal pure returns (bytes memory) {
        Step[] memory steps = new Step[](1);
        steps[0] = step;
        return abi.encode(steps);
    }

    /// @dev A program of two steps.
    function build(
        Step memory first,
        Step memory second
    ) internal pure returns (bytes memory) {
        Step[] memory steps = new Step[](2);
        steps[0] = first;
        steps[1] = second;
        return abi.encode(steps);
    }

    function call(
        address target,
        bytes memory data
    ) internal pure returns (Step memory) {
        return Step(Do.CALL, target, 0, 0, data);
    }

    function callWithValue(
        address target,
        uint256 value,
        bytes memory data
    ) internal pure returns (Step memory) {
        return Step(Do.CALL, target, 0, value, data);
    }

    function tryCall(
        address target,
        bytes memory data
    ) internal pure returns (Step memory) {
        return Step(Do.TRY_CALL, target, 0, 0, data);
    }

    function callWithCaller(
        address target,
        bytes memory data,
        uint256 value
    ) internal pure returns (Step memory) {
        return Step(Do.CALL_WITH_CALLER, target, 0, value, data);
    }

    function delegatecall(
        address target,
        bytes memory data
    ) internal pure returns (Step memory) {
        return Step(Do.DELEGATECALL, target, 0, 0, data);
    }

    function eval(
        bytes memory inner
    ) internal pure returns (Step memory) {
        return Step(Do.EVAL, address(0), 0, 0, inner);
    }

    function sstore(
        bytes32 key,
        uint256 value
    ) internal pure returns (Step memory) {
        return Step(Do.SSTORE, address(0), key, value, "");
    }

    function sload(
        bytes32 key
    ) internal pure returns (Step memory) {
        return Step(Do.SLOAD, address(0), key, 0, "");
    }

    function tstore(
        bytes32 key,
        uint256 value
    ) internal pure returns (Step memory) {
        return Step(Do.TSTORE, address(0), key, value, "");
    }

    function tload(
        bytes32 key
    ) internal pure returns (Step memory) {
        return Step(Do.TLOAD, address(0), key, 0, "");
    }

    function log(
        bytes memory data
    ) internal pure returns (Step memory) {
        return Step(Do.LOG, address(0), 0, 0, data);
    }

    function create(
        bytes memory initCode
    ) internal pure returns (Step memory) {
        return Step(Do.CREATE, address(0), 0, 0, initCode);
    }

    function read(
        Do what
    ) internal pure returns (Step memory) {
        return Step(what, address(0), 0, 0, "");
    }

    function word(
        uint256 value
    ) internal pure returns (Step memory) {
        return Step(Do.WORD, address(0), 0, value, "");
    }
}
