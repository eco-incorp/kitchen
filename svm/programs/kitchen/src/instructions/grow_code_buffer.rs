use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

use crate::error::Error;
use crate::state::CodeBuffer;
use crate::{CODE_BUFFER_SEED, CODE_SEED, GROWTH_STEP};

/// Grows the code account one `GROWTH_STEP` toward the stored capacity.
///
/// Argument-free on purpose: the target lives in the account, so a grow cannot be pointed at a
/// different size. At or above capacity it returns `Ok` and changes nothing, so a client can emit
/// `ceil(capacity / GROWTH_STEP)` copies in one transaction and stop cleanly.
#[derive(Accounts)]
pub struct GrowCodeBuffer<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        has_one = owner,
        seeds = [CODE_BUFFER_SEED, owner.key().as_ref(), &code_buffer.nonce.to_le_bytes()],
        bump = code_buffer.bump,
        constraint = !code_buffer.finalized @ Error::CodeBufferFinalized,
    )]
    pub code_buffer: Account<'info, CodeBuffer>,
    /// CHECK: pure bytecode. This program owns the layout and never deserializes it.
    #[account(
        mut,
        seeds = [CODE_SEED, code_buffer.key().as_ref()],
        bump = code_buffer.code_bump,
    )]
    pub code: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub(crate) fn handler(ctx: Context<GrowCodeBuffer>) -> Result<()> {
    let code = ctx.accounts.code.to_account_info();
    let current_size = code.data_len();
    let target_size = ctx.accounts.code_buffer.capacity as usize;
    if current_size >= target_size {
        return Ok(());
    }

    let new_size = (current_size + GROWTH_STEP as usize).min(target_size);
    let top_up = Rent::get()?
        .minimum_balance(new_size)
        .saturating_sub(code.lamports());
    if top_up > 0 {
        transfer(
            CpiContext::new(
                ctx.accounts.system_program.key(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: code.clone(),
                },
            ),
            top_up,
        )?;
    }
    // `resize` zero-extends, so freshly exposed bytes are never stale.
    code.resize(new_size)?;

    Ok(())
}
