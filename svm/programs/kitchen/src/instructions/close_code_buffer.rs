use anchor_lang::prelude::*;
use anchor_lang::system_program;

use crate::error::Error;
use crate::state::CodeBuffer;
use crate::{CODE_BUFFER_SEED, CODE_SEED};

/// Reaps both accounts and returns their rent to the owner.
///
/// Close → re-create at the same nonce is the sanctioned recompile path, which is why a code buffer
/// address alone is never a cross-lifecycle trust anchor: executors that cache one must pin the
/// content hash.
///
/// `expected_sha256` gates the close on the stored hash, killing the check-then-act race between
/// reading a code buffer's content and closing it. An unfinalized code buffer's stored hash is all-zeros, so
/// a zero pin means "close only while unsealed". `None` is the unchecked variant.
#[derive(Accounts)]
pub struct CloseCodeBuffer<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        close = owner,
        has_one = owner,
        seeds = [CODE_BUFFER_SEED, owner.key().as_ref(), &code_buffer.nonce.to_le_bytes()],
        bump = code_buffer.bump,
    )]
    pub code_buffer: Account<'info, CodeBuffer>,
    /// CHECK: pure bytecode. This program owns the layout and never deserializes it.
    #[account(
        mut,
        seeds = [CODE_SEED, code_buffer.key().as_ref()],
        bump = code_buffer.code_bump,
    )]
    pub code: UncheckedAccount<'info>,
}

pub(crate) fn handler(
    ctx: Context<CloseCodeBuffer>,
    expected_sha256: Option<[u8; 32]>,
) -> Result<()> {
    if let Some(expected) = expected_sha256 {
        require!(
            ctx.accounts.code_buffer.content_sha256 == expected,
            Error::CodeBufferHashMismatch
        );
    }

    // The metadata account is reaped by the `close` constraint; the code account is drained here.
    let code = ctx.accounts.code.to_account_info();
    let refund = code.lamports();
    **code.try_borrow_mut_lamports()? = 0;
    **ctx
        .accounts
        .owner
        .to_account_info()
        .try_borrow_mut_lamports()? += refund;

    // resize(0) + assign back to the system program: the account is reaped at transaction end and
    // a same-transaction revival cannot masquerade as staged bytecode.
    code.resize(0)?;
    code.assign(&system_program::ID);

    Ok(())
}
