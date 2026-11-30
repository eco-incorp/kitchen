#![cfg_attr(not(target_os = "solana"), allow(unexpected_cfgs))]
//! Sauce **Kitchen** — the per-owner bytecode loader for the SVM engine.
//!
//! Owns two PDAs per code buffer: a [`state::CodeBuffer`] metadata account and a code account holding
//! pure bytecode. `finalize_code_buffer` shrinks the code account to exactly the finalized length, so
//! `sha256(code account) == content_sha256` and the program the engine is handed is exactly the
//! finalized bytes. All staging lives here, so an engine holds no code of its own.

mod error;
// Not under `instructions/`: `ExecutionFee` is the accounts both cook transports COMPOSE, and
// `charge` is what they call — neither is an instruction, and `instructions/` is one file per
// instruction.
mod execution_fee;
mod instructions;
mod state;

use anchor_lang::prelude::*;
pub use error::Error;
pub use execution_fee::{ExecutionFee, ExecutionFeeSet, ExecutionFeesWithdrawn};
pub use instructions::*;
pub use state::{CodeBuffer, ExecutionFeeConfig};

// The kitchen's address is FIXED, and the program is upgraded in place rather than redeployed. Every
// code buffer and Pot PDA derives from it, so a new address would orphan every account this program
// has ever minted — the opposite posture to the engine, whose address is chosen per cook and so may
// change freely with each release.
declare_id!("SauceYLdWyabKFwtevSAgsSDoMjCoTKtx1HTb63eJot");

/// sha256("global:close_account")[..8]: the engine instruction `close_pot` calls.
/// A unit test pins it.
pub const CLOSE_ACCOUNT_DISCRIMINATOR: [u8; 8] = [0x7d, 0xff, 0x95, 0x0e, 0x6e, 0x22, 0x48, 0x18];
/// sha256("global:execute")[..8]: the engine instruction `cook` calls.
/// A unit test pins it.
pub const EXECUTE_DISCRIMINATOR: [u8; 8] = [0x82, 0xdd, 0xf2, 0x9a, 0x0d, 0xc1, 0xbd, 0x1d];
/// sha256("global:execute_from_account")[..8]: the engine instruction `cook_from_account` calls.
/// A unit test pins it.
pub const EXECUTE_FROM_ACCOUNT_DISCRIMINATOR: [u8; 8] =
    [0x71, 0x2c, 0xd5, 0x72, 0x82, 0x95, 0x58, 0xc3];

/// `cook`'s discriminator: Anchor's for an instruction named `cook_v2`,
/// sha256("global:cook_v2")[..8]. A unit test pins it.
///
/// A cook's discriminator names its argument layout. kitchen-svm 1.1.0 put `pot_bump` after
/// `pot_salt` in both cooks, so both took new discriminators and kept their names. The 1.0.0 ones
/// were Anchor's defaults for `cook` and `cook_from_account`, and no instruction here answers to
/// them, so every 1.0.0 cook fails `InstructionFallbackNotFound` at dispatch, before Anchor reads
/// an account or an argument. Under a shared discriminator the arguments would have decided, and
/// Borsh reads them field by field without requiring the data to end: a 1.0.0 inline cook of a
/// 506-byte program led by a zero byte decodes as a 1.1.0 cook of a Pot whose canonical bump is 250, with
/// a one-byte program the Kitchen would have charged for and run
/// (`a_1_0_0_cook_matches_no_instruction`).
pub const COOK_DISCRIMINATOR: [u8; 8] = [0x33, 0x39, 0xa8, 0x09, 0xf0, 0x97, 0x9a, 0x01];
/// `cook_from_account`'s discriminator: Anchor's for an instruction named `cook_from_account_v2`,
/// sha256("global:cook_from_account_v2")[..8]. See [`COOK_DISCRIMINATOR`].
pub const COOK_FROM_ACCOUNT_DISCRIMINATOR: [u8; 8] =
    [0xf1, 0x18, 0xf7, 0x23, 0x4c, 0x2e, 0xf0, 0xd1];

/// Largest program a code buffer may hold.
///
/// Bounded by `finalize_code_buffer`, which hashes the whole program in **one instruction**:
/// measured at 531,110 CU at this size, against the 1,400,000 a transaction can request — ~2.6x
/// headroom, and `finalize_at_max_code_len_fits_the_compute_budget` asserts it. A cap above what
/// finalize can hash would be worse than no cap:
/// a program could be written across every chunk and
/// then be impossible to finalize, the failure landing
/// on the last instruction after all the cost
/// was paid.
///
/// Not the account ceiling. `MAX_PERMITTED_DATA_LENGTH` is 10
/// MiB, but finalize cannot hash that in
/// one instruction, and the staging cost — one transaction per ~900-byte chunk, one
/// `grow_code_buffer` per [`GROWTH_STEP`], and rent on a `len`-sized account for as long as the
/// program lives — scales the whole way there.
///
/// This ceiling is set by the bytes `finalize` can hash in one instruction. A higher ceiling
/// would require a staging protocol that can hash across instructions.
#[constant]
pub const MAX_CODE_LEN: u32 = 1_048_576;

/// The most an account may grow in one instruction. A code buffer past this is reached by repeating
/// `grow_code_buffer`; the runtime measures the delta against the length at instruction entry, so one
/// step per instruction is always legal.
#[constant]
pub const GROWTH_STEP: u32 =
    anchor_lang::solana_program::entrypoint::MAX_PERMITTED_DATA_INCREASE as u32;

#[constant]
// The BYTES stay `b"buffer"` while the constant is named for what the account holds: the seed is
// the wire format, and changing it would move every code-buffer and code PDA already on chain.
pub const CODE_BUFFER_SEED: &[u8] = b"buffer";
#[constant]
pub const CODE_SEED: &[u8] = b"code";
#[constant]
pub const POT_SEED: &[u8] = b"pot";
#[constant]
pub const EXECUTION_FEE_SEED: &[u8] = b"execution_fee";

/// Largest Pot this program will mint. A Pot is created at its final size and can never grow —
/// `realloc` belongs to the owning program, which is the engine — so this is a ceiling on a
/// one-time choice rather than on a running total. Held at one `MAX_PERMITTED_DATA_INCREASE`
/// because that is the most the System Program will allocate in a single instruction.
#[constant]
pub const MAX_POT_LEN: u32 = GROWTH_STEP;

#[program]
pub mod kitchen {
    use super::*;

    pub fn initialize_execution_fee(
        ctx: Context<InitializeExecutionFee>,
        initial_fee: u64,
    ) -> Result<()> {
        instructions::initialize_execution_fee::handler(ctx, initial_fee)
    }

    pub fn set_execution_fee(ctx: Context<SetExecutionFee>, fee: u64) -> Result<()> {
        instructions::set_execution_fee::handler(ctx, fee)
    }

    /// `None` withdraws everything above the rent floor.
    pub fn withdraw_execution_fees(
        ctx: Context<WithdrawExecutionFees>,
        amount: Option<u64>,
    ) -> Result<()> {
        instructions::withdraw_execution_fees::handler(ctx, amount)
    }

    pub fn create_code_buffer(
        ctx: Context<CreateCodeBuffer>,
        nonce: u64,
        capacity: u32,
    ) -> Result<()> {
        instructions::create_code_buffer::handler(ctx, nonce, capacity)
    }

    pub fn create_pot(ctx: Context<CreatePot>, salt: [u8; 32], space: u32) -> Result<()> {
        instructions::create_pot::handler(ctx, salt, space)
    }

    pub fn close_pot(ctx: Context<ClosePot>, salt: [u8; 32]) -> Result<()> {
        instructions::close_pot::handler(ctx, salt)
    }

    pub fn grow_code_buffer(ctx: Context<GrowCodeBuffer>) -> Result<()> {
        instructions::grow_code_buffer::handler(ctx)
    }

    pub fn write_code_buffer(
        ctx: Context<WriteCodeBuffer>,
        offset: u32,
        chunk: Vec<u8>,
    ) -> Result<()> {
        instructions::write_code_buffer::handler(ctx, offset, chunk)
    }

    pub fn finalize_code_buffer(
        ctx: Context<FinalizeCodeBuffer>,
        len: u32,
        expected_sha256: [u8; 32],
    ) -> Result<()> {
        instructions::finalize_code_buffer::handler(ctx, len, expected_sha256)
    }

    /// `pot_bump` is the Pot's canonical bump, the one `create_pot` minted it with.
    #[instruction(discriminator = &COOK_DISCRIMINATOR)]
    pub fn cook<'info>(
        ctx: Context<'info, Cook<'info>>,
        pot_salt: [u8; 32],
        pot_bump: u8,
        bytecode: Vec<u8>,
        max_execution_fee: u64,
    ) -> Result<()> {
        instructions::cook::handler(ctx, pot_salt, pot_bump, bytecode, max_execution_fee)
    }

    /// `pot_bump` is the Pot's canonical bump, the one `create_pot` minted it with.
    #[instruction(discriminator = &COOK_FROM_ACCOUNT_DISCRIMINATOR)]
    pub fn cook_from_account<'info>(
        ctx: Context<'info, CookFromAccount<'info>>,
        pot_salt: [u8; 32],
        pot_bump: u8,
        pin: Option<[u8; 32]>,
        max_execution_fee: u64,
    ) -> Result<()> {
        instructions::cook_from_account::handler(ctx, pot_salt, pot_bump, pin, max_execution_fee)
    }

    pub fn close_code_buffer(
        ctx: Context<CloseCodeBuffer>,
        expected_sha256: Option<[u8; 32]>,
    ) -> Result<()> {
        instructions::close_code_buffer::handler(ctx, expected_sha256)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `Anchor.toml` carries two values this crate also owns, and the CLI trusts the file over the
    /// crate: the program address it stamps into the released IDL, and the anchor version whose
    /// macro produced the fragments it stitches. Both are transcription, so both are pinned here.
    #[test]
    fn anchor_toml_agrees_with_this_crate() {
        let toml = include_str!("../../../Anchor.toml");

        let address = toml
            .lines()
            .find_map(|line| line.strip_prefix("kitchen = "))
            .expect("Anchor.toml declares the kitchen's address")
            .trim()
            .trim_matches('"');
        assert_eq!(
            address,
            ID.to_string(),
            "Anchor.toml's program address has drifted from declare_id!"
        );

        let toolchain = toml
            .lines()
            .find_map(|line| line.strip_prefix("anchor_version = "))
            .expect("Anchor.toml pins an anchor version")
            .trim()
            .trim_matches('"');
        let lang = include_str!("../Cargo.toml")
            .lines()
            .find_map(|line| line.strip_prefix("anchor-lang = "))
            .expect("the crate depends on anchor-lang")
            .trim()
            .trim_matches('"');
        assert_eq!(
            toolchain, lang,
            "Anchor.toml's toolchain has drifted from the anchor-lang dependency"
        );
    }

    /// The discriminators of the three engine
    /// instructions this program
    /// calls, each the sighash
    /// of the instruction's name. They are the
    /// interface between the two programs: an engine
    /// answers these names, so a constant that drifted
    /// from its name would reach `close_pot` or a
    /// cook as a runtime `InvalidInstruction`.
    #[test]
    fn engine_discriminators_are_their_instruction_sighashes() {
        for (name, constant) in [
            ("execute_from_account", EXECUTE_FROM_ACCOUNT_DISCRIMINATOR),
            ("close_account", CLOSE_ACCOUNT_DISCRIMINATOR),
            ("execute", EXECUTE_DISCRIMINATOR),
        ] {
            let sighash = solana_sha256_hasher::hash(format!("global:{name}").as_bytes());
            assert_eq!(constant, sighash.as_ref()[..8], "{name}");
        }
    }

    /// The cooks' discriminators are Anchor's for `cook_v2` and `cook_from_account_v2`, and the
    /// generated instruction types, which the IDL and every Rust client take them from, carry them.
    /// That no instruction answers the 1.0.0 ones is `a_1_0_0_cook_matches_no_instruction`'s to show:
    /// the dispatcher tries every instruction, where a list here would have to be kept complete.
    #[test]
    fn the_cooks_take_the_v2_discriminators() {
        for (name, constant, generated) in [
            (
                "cook_v2",
                COOK_DISCRIMINATOR,
                <instruction::Cook as Discriminator>::DISCRIMINATOR,
            ),
            (
                "cook_from_account_v2",
                COOK_FROM_ACCOUNT_DISCRIMINATOR,
                <instruction::CookFromAccount as Discriminator>::DISCRIMINATOR,
            ),
        ] {
            let sighash = solana_sha256_hasher::hash(format!("global:{name}").as_bytes());
            assert_eq!(constant, sighash.as_ref()[..8], "{name}");
            assert_eq!(generated, constant, "{name}");
        }
    }

    #[test]
    fn buffer_layout_is_eighty_three_bytes() {
        assert_eq!(CodeBuffer::INIT_SPACE, 83);
    }
}
