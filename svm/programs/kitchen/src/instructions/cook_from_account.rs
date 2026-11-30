use anchor_lang::prelude::*;

use crate::error::Error;
use crate::execution_fee::*;
use crate::instructions::cpi;
use crate::state::CodeBuffer;
use crate::{CODE_BUFFER_SEED, CODE_SEED, EXECUTE_FROM_ACCOUNT_DISCRIMINATOR, POT_SEED};

/// Executes a finalized code buffer by CPI-ing the engine's `execute_from_account`, signing for the
/// owner's Pot so the program can write its own storage.
///
/// The bytecode is forwarded **by reference** in the CPI's account list — never read into a `Vec`
/// or copied into CPI data. Unlike [`cook`](super::cook), staged execution is not bounded by the
/// bytes that fit in a single transaction.
///
/// **Not permissionless — `owner` signs.** That is a deliberate reversal, and it is forced by
/// the Pot rather than chosen for tidiness. A permissionless cook let the caller pick both the
/// moment and the whole `remaining_accounts` tail; the engine addresses accounts by *index*, so
/// whoever supplies the tail decides what every index in the compiled program resolves to. That was
/// harmless while the invocation carried no owner of its own. Signing for a Pot ends that: a
/// third party could otherwise run the victim's own bytecode, at a time of their choosing, against
/// substituted accounts, with the victim's Pot signed — feeding forged inputs to the program whose
/// output lands in that Pot, and (once anything ever names a Pot as an owner) directing a
/// Pot-signed CPI at accounts of their choice. `pin` does not close it: pinning fixes the *code*,
/// and the substitution is in the *accounts*.
///
/// The narrower fix — keep it open and let anyone
/// run a code buffer, but sign the Pot only when the
/// owner also signed — is the same predicate written twice. If the interesting case for a
/// permissionless keeper returns, the shape to reach for is an explicit delegation account, not a
/// relaxation here.
#[derive(Accounts)]
#[instruction(pot_salt: [u8; 32], pot_bump: u8)]
pub struct CookFromAccount<'info> {
    /// Seed material for the code buffer and the Pot, and the authorization for both: see the note above
    /// on why this cannot be an `UncheckedAccount` once a Pot is signed for.
    pub owner: Signer<'info>,
    #[account(
        has_one = owner,
        seeds = [CODE_BUFFER_SEED, owner.key().as_ref(), &code_buffer.nonce.to_le_bytes()],
        bump = code_buffer.bump,
        constraint = code_buffer.finalized @ Error::CodeBufferNotFinalized,
    )]
    pub code_buffer: Account<'info, CodeBuffer>,
    /// CHECK: pure bytecode, forwarded to the engine by reference and never deserialized here.
    #[account(
        seeds = [CODE_SEED, code_buffer.key().as_ref()],
        bump = code_buffer.code_bump,
    )]
    pub code: UncheckedAccount<'info>,
    /// CHECK: the engine to run, chosen by the caller. There is deliberately no address
    /// constraint: the kitchen pins no engine, so this account IS authoritative for where the CPI
    /// goes. An earlier revision pinned it and warned against exactly this change — that guarantee
    /// is now given up on purpose, and `owner`'s signature is what stands in its place.
    pub engine_program: UncheckedAccount<'info>,
    /// CHECK: the acting Pot — a PDA
    /// of this program, `[POT_SEED, owner, pot_salt]` at `pot_bump`.
    /// The `seeds` constraint validates `pot_bump`, as
    /// in `cook`. The supplied engine receives
    /// the Pot address and the signature produced by `invoke_signed`.
    #[account(seeds = [POT_SEED, owner.key().as_ref(), &pot_salt], bump = pot_bump)]
    pub pot: UncheckedAccount<'info>,
    pub fee: ExecutionFee<'info>,
}

pub(crate) fn handler<'info>(
    ctx: Context<'info, CookFromAccount<'info>>,
    pot_salt: [u8; 32],
    pot_bump: u8,
    pin: Option<[u8; 32]>,
    max_execution_fee: u64,
) -> Result<()> {
    if let Some(expected) = pin {
        require!(
            ctx.accounts.code_buffer.content_sha256 == expected,
            Error::CodeBufferHashMismatch
        );
    }

    ctx.accounts.fee.charge(max_execution_fee)?;
    cpi::cook(
        &ctx.accounts.owner,
        &ctx.accounts.engine_program,
        &ctx.accounts.pot,
        pot_salt,
        pot_bump,
        ctx.remaining_accounts,
        Some(ctx.accounts.code.to_account_info()),
        EXECUTE_FROM_ACCOUNT_DISCRIMINATOR,
        Vec::new(),
    )
}
