// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/// @title IHandlers
/// @notice A Private Pot's answers to calls it was never written for: a program its owner
///         registers per selector, which the {Router}'s fallback runs when that selector reaches the
///         Pot. A messenger's delivery, a signed program anyone may submit, a view another contract
///         asks the Pot: each is a program, and the Router only dispatches. Beside them, the
///         interfaces the Pot declares through ERC-165.
/// @dev DISPATCH ORDER. The Pot's own functions answer first, then the Router's, and only a selector
///      neither declares reaches the Router's fallback. A record for a selector the Pot or the Router
///      answers is never run. The five functions below are answered by that fallback too, before any
///      record, rather than declared by the Router, so the swap methods' dispatch is what it was
///      without them; this interface is how a caller encodes them.
///
///      VALUE. These five are declared non-payable or view, which is what an ABI-driven caller
///      encodes, but they reach the Pot's and the Router's payable fallbacks, and none checks
///      `msg.value`. Value sent with a raw call is accepted and stays in the Pot. Send none.
///
///      TWO MODES, chosen by the record alone, never by the caller:
///        - COOK: the program runs through the Pot's own `cook(engine, program)`, which the Router
///          calls on the Pot with the Pot's balance as value (the call's value is already in it), so
///          `cook` takes the Kitchen's fee out of it and refuses `FeeNotPaid` when it is short. It
///          may write. Each run is a cook: the engine gate, the fee and the in-flight engine are
///          all `cook`'s. It is refused, `SwapInFlight`, while one of the Pot's swaps or flashes is
///          in flight: nothing a leg calls can run a handler's cook inside it.
///        - VIEW (`readOnly`): the Router STATICCALLs the Pot's {runReadOnly}, which delegatecalls
///          the engine with the program. Every frame from the STATICCALL down is static, whatever
///          the caller did, so the program reads the Pot and writes nothing. No fee. Value sent with
///          a call that reaches a view stays in the Pot.
///
///      REGISTER WHAT CALLERS STATICCALL AS A VIEW. A cook writes (its fee, its in-flight engine),
///      so a STATICCALL that reaches a cook-mode record halts in a static frame, which consumes all
///      the gas it was given. A selector its callers reach by STATICCALL — `isValidSignature`, an
///      endpoint's view — must be registered with `readOnly` true.
///
///      WHAT A PROGRAM RECEIVES. The engine is called with the program followed by
///      `abi.encode(caller, value, data)`: the address that called the Pot, the value it sent, and
///      the whole calldata, selector included. The engine's own caller is the Pot itself in both
///      modes, and its value is the Pot's balance in a cook and zero in a view, so a program reads
///      the caller and the value from these arguments. Its output is the call's return data,
///      verbatim, with no ABI wrapper. A revert is bubbled the same way.
///
///      ONLY A PRIVATE POT WHOSE ROUTER IS NOT FIXED holds handlers or interfaces. A Shared Pot
///      runs anyone's programs, and a Private Pot fixes its Router for an owner who cooks programs
///      other people wrote; on either, a record could have been written by any program it ran, and
///      would run again for whoever calls its selector. {setHandler} and {setInterface} refuse on
///      both (`SharedPot`, `RouterFixed`), the fallback refuses to run a record it finds on either,
///      and {supportsInterface} answers false there. Which kind a Pot is, is read off its
///      immutables, never its storage.
///
///      A HANDLER MUST AUTHENTICATE ITS CALLER. Anyone can send the Pot any calldata, so a program
///      answering a messenger checks `caller` is that messenger and that the message's origin
///      sender is this Pot (a Kitchen minting by CREATE3 gives a Pot the same address on every chain
///      for the same owner, salt and kind), and a program answering a signature checks a signature
///      bound to this Pot and chain. Nothing else does. A cook is paid from the Pot's balance whoever
///      calls, at the Kitchen's fee when the call arrives and with no ceiling: a handler that
///      reverts undoes the fee, and one that succeeds for anyone lets anyone spend the Pot's
///      balance on fees, one fee per call.
///
///      Records live in the Pot's storage, ERC-7201 namespaces `sauce.storage.Handlers` (selector to
///      `{ address bytecode; bool isView; }`, one word) and `sauce.storage.Interfaces` (interface id
///      to bool). A program cooked on the Pot can rewrite them, as it can the Pot's Router slot: on
///      a Pot that holds them, every such program is one the owner chose.
interface IHandlers {
    /// @notice {setHandler} stored `selector`'s record: the code contract holding its engine and
    ///         program, and its mode. `bytecode` is zero when the record was cleared. Emitted by the
    ///         Pot.
    event HandlerSet(bytes4 indexed selector, address bytecode, bool readOnly);

    /// @notice {setInterface} set whether the Pot declares `interfaceId`. Emitted by the Pot.
    event InterfaceSet(bytes4 indexed interfaceId, bool supported);

    /// @notice Answer `selector` with `program`, run on `engine`. The Pot's owner, or the Pot
    ///         itself, only, on a Private Pot whose Router is not fixed.
    /// @dev Deploys a code contract whose runtime is `0x00 ++ engine ++ program` (the leading STOP
    ///      makes it uncallable) by CREATE2 from the Pot with salt zero, so the same engine and
    ///      program share one code contract however many selectors they answer, and registering
    ///      them again deploys nothing. A code contract is read for a few thousand gas where the
    ///      same bytes in storage would cost a cold SLOAD per word; the program's length is bounded
    ///      by EIP-170, 24,555 bytes.
    ///
    ///      An empty `program` clears the record, and `engine` and `readOnly` are ignored.
    /// @param selector The selector to answer.
    /// @param engine The engine the program runs on. It must have code; a cook names it to `cook`,
    ///        so it must be one the engine gate passes for this Pot.
    /// @param program The compiled program, without arguments: the Router appends them per call.
    /// @param readOnly True to run the program as a view, static and fee-free; false to run it as a
    ///        cook.
    function setHandler(
        bytes4 selector,
        address engine,
        bytes calldata program,
        bool readOnly
    ) external;

    /// @notice `selector`'s record: zero, empty and false when there is none.
    /// @dev A record naming an address that is not a code contract `setHandler` deployed (an
    ///      account with no code, or less than the STOP and the engine) was written by something
    ///      other than `setHandler`; this reverts `UnknownSelector(selector)` for it, as the
    ///      fallback does, rather than reading it.
    function handler(
        bytes4 selector
    ) external view returns (address engine, bytes memory program, bool readOnly);

    /// @notice Run the view handler for `data`'s selector, with `caller`, `value` and `data` as its
    ///         arguments. The Pot itself only.
    /// @dev The Router's fallback reaches it by STATICCALL to the Pot, which is what makes the run
    ///      read-only; anything else that calls it is already code running as the Pot. It runs only a
    ///      record registered as a view, so not even the Pot itself can run a cook-mode program here
    ///      without the fee. Its calldata after the selector IS the program's arguments, so it is
    ///      appended to the program as it arrived. Answers the program's output verbatim.
    function runReadOnly(
        address caller,
        uint256 value,
        bytes calldata data
    ) external;

    /// @notice Declare, or stop declaring, `interfaceId` through {supportsInterface}. The Pot's
    ///         owner, or the Pot itself, only, on a Private Pot whose Router is not fixed.
    function setInterface(
        bytes4 interfaceId,
        bool supported
    ) external;

    /// @notice ERC-165. True for ERC-165's own id and for every id {setInterface} declared, on a
    ///         Private Pot whose Router is not fixed; false for `0xffffffff`, for any other id, and
    ///         for every id on any other Pot. Never reverts on a Pot.
    /// @dev Answered natively, not by a handler, so it fits the 30,000 gas ERC-165 checkers give each
    ///      probe, cold Pot included. A record for `supportsInterface` never runs.
    function supportsInterface(
        bytes4 interfaceId
    ) external view returns (bool);
}
