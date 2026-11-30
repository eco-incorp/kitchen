use anchor_lang::prelude::*;

use crate::execution_fee::*;
use crate::instructions::cpi;
use crate::{EXECUTE_DISCRIMINATOR, POT_SEED};

/// Executes bytecode passed inline by CPI-ing the engine's `execute`, signing for the owner's
/// Pot so the program can write its own storage.
///
/// The counterpart to [`cook_from_account`](super::cook_from_account), and the pair mirrors the
/// engine's own `execute` / `execute_from_account`: same engine, same account indices, same
/// Pot signing — only the bytecode's route differs. A program that runs one way runs the other way
/// identically, which is the property `both_cook_transports_agree_on_the_same_program` asserts.
///
/// **Bounded by the transaction, which is why staging still exists.** The program travels in
/// instruction data, so it is capped by the transaction packet and by the CPI data budget — the
/// same ceilings that made `cook_from_account` forward its bytecode by reference. Anything past a
/// few hundred bytes belongs in a code buffer. This transport is for programs small enough that staging
/// them across `create_code_buffer` → `write_code_buffer`
/// → `finalize_code_buffer` costs more transactions than
/// running them.
///
/// **No `pin`.** `pin` gates a cook on the
/// code buffer's recorded `content_sha256` — a promise that the
/// bytes on chain are the bytes the caller compiled. Here the caller supplies the bytes in the same
/// transaction that runs them, so there is no stored image to disagree with and nothing a hash
/// could establish. A `pin` parameter would compare the caller's bytes against the caller's own
/// hash of them.
///
/// There is no code buffer to hash, finalize or trim. The bytes after the Pot header are the
/// entire inline program.
#[derive(Accounts)]
#[instruction(pot_salt: [u8; 32], pot_bump: u8)]
pub struct Cook<'info> {
    /// Seed material for the Pot and the authorization to sign for it. Unlike
    /// `cook_from_account` there is no code buffer to prove ownership of, so this signature is the only
    /// thing tying the cook to the Pot it writes.
    pub owner: Signer<'info>,
    /// CHECK: the engine to run, chosen by the caller — as in `cook_from_account`, with no
    /// address constraint, so this account is authoritative for where the CPI goes.
    pub engine_program: UncheckedAccount<'info>,
    /// CHECK: the acting Pot — a PDA
    /// of this program, `[POT_SEED, owner, pot_salt]` at `pot_bump`.
    /// The kitchen signs it via `invoke_signed`. The `seeds` constraint validates the address on
    /// this side with the caller's `pot_bump`:
    /// one `create_program_address`, where a bare `bump`
    /// would search for the canonical one on every cook. The supplied engine receives the Pot
    /// address and signature. The account need not exist when a program uses no Pot storage.
    #[account(seeds = [POT_SEED, owner.key().as_ref(), &pot_salt], bump = pot_bump)]
    pub pot: UncheckedAccount<'info>,
    pub fee: ExecutionFee<'info>,
}

pub(crate) fn handler<'info>(
    ctx: Context<'info, Cook<'info>>,
    pot_salt: [u8; 32],
    pot_bump: u8,
    bytecode: Vec<u8>,
    max_execution_fee: u64,
) -> Result<()> {
    // Charge in the Kitchen, before invoking any caller-selected engine. A failed engine CPI rolls this transfer back with the rest of the instruction; a cook pays once however many
    // programs it runs.
    ctx.accounts.fee.charge(max_execution_fee)?;
    cpi::cook(
        &ctx.accounts.owner,
        &ctx.accounts.engine_program,
        &ctx.accounts.pot,
        pot_salt,
        pot_bump,
        ctx.remaining_accounts,
        None,
        EXECUTE_DISCRIMINATOR,
        bytecode,
    )
}
