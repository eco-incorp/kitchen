# kitchen-svm v1 stability declaration

Version 1.0.0 starts the stable compatibility policy documented in this package’s
release notes. The commitment covers the published Anchor IDL: instruction names and arguments, account lists and roles, and PDA seeds used by clients. Incompatible changes require a major version.

This declaration intentionally promotes the existing implementation to v1; it does
not change runtime behavior. Documented differences between EVM and SVM remain.
See [Kitchen address identity](../../../docs/kitchen/release-addresses.md). The EVM Kitchen
implementation's address derives from its initcode after kitchen-evm 1.0.0, and from
its version up to it. The SVM Kitchen remains at its fixed program address.

## Historical v1 exception: cooks take the Pot's bump

Kitchen 1.1.0 changes the arguments and discriminators of `cook` and `cook_from_account`.
This release is an exception to the usual major-version rule.

- **Arguments.** Both cooks take `pot_bump: u8` after `pot_salt`: the Pot's canonical bump, which a
  client gets beside the address from `findProgramAddressSync(["pot", owner, salt], kitchen)`. The
  Kitchen checks the Pot's address with it, one `create_program_address`, instead of searching for
  the bump on every cook.
- **Discriminators.** Both keep their names and take Anchor's discriminators for `cook_v2` and
  `cook_from_account_v2` (`3339a809f0979a01`, `f118f7234c2ef0d1`), which the IDL carries. No
  instruction answers the 1.0.0 ones (`93e9cdefc815be9f`, `f7a6c3f84eb09354`).

The rest of the IDL is unchanged: the other instructions, every account list and role, the PDA seeds
(the bump is not a seed), the errors and the constants. `create_pot` still mints a Pot at its
canonical bump only, so a cook naming an existing Pot with any other bump fails `ConstraintSeeds`.

Every client that builds a cook is affected: the SDK, and anything else encoding `cook` or
`cook_from_account` from the 1.0.0 IDL. The Kitchen is upgraded in place at its fixed program id, so
no window exists in which both layouts work. After the upgrade a 1.0.0 cook fails
`InstructionFallbackNotFound` (101) at dispatch, before an account or an argument is read, so no fee
moves and no engine runs; before it, a 1.1.0 cook fails the same way. Pot addresses and the
Kitchen-to-engine interface are unchanged.
`a_1_0_0_cook_matches_no_instruction` pins the refusal of every 1.0.0 cook.

Rollout:

1. Pin client cook builders to the `kitchen-idl.json` for the release installed on each cluster.
2. Rehearse the Kitchen upgrade and qualify the exact released pair. Upgrade devnet before mainnet.
3. Move clients to the new layout when each cluster upgrades.
