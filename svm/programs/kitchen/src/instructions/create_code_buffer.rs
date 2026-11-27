use anchor_lang::prelude::*;

use crate::error::Error;
use crate::state::CodeBuffer;
use crate::{CODE_BUFFER_SEED, CODE_SEED, GROWTH_STEP, MAX_CODE_LEN};

/// Creates the metadata account and the code account's first growth step.
///
/// Anchor's `init` already tolerates a pre-funded destination — its `create_account` helper falls
/// back to transfer → allocate → assign when the address holds lamports — so a stray dust deposit
/// at the derivable PDA cannot grief staging.
#[derive(Accounts)]
#[instruction(nonce: u64, capacity: u32)]
pub struct CreateCodeBuffer<'info> {
    // The capacity guard lives here, not on `code`: Anchor evaluates constraints in field order,
    // and it must reject before `code`'s `init` tries to allocate a zero-length account.
    #[account(
        mut,
        constraint = capacity > 0 && capacity <= MAX_CODE_LEN @ Error::CapacityOutOfRange,
    )]
    pub owner: Signer<'info>,
    #[account(
        init,
        payer = owner,
        space = 8 + CodeBuffer::INIT_SPACE,
        seeds = [CODE_BUFFER_SEED, owner.key().as_ref(), &nonce.to_le_bytes()],
        bump,
    )]
    pub code_buffer: Account<'info, CodeBuffer>,
    /// CHECK: pure bytecode. This program owns the layout and never deserializes it.
    #[account(
        init,
        payer = owner,
        owner = crate::ID,
        space = capacity.min(GROWTH_STEP) as usize,
        seeds = [CODE_SEED, code_buffer.key().as_ref()],
        bump,
    )]
    pub code: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub(crate) fn handler(ctx: Context<CreateCodeBuffer>, nonce: u64, capacity: u32) -> Result<()> {
    let code_buffer = &mut ctx.accounts.code_buffer;

    code_buffer.owner = ctx.accounts.owner.key();
    code_buffer.nonce = nonce;
    code_buffer.content_sha256 = [0u8; 32];
    code_buffer.capacity = capacity;
    code_buffer.len = 0;
    code_buffer.finalized = false;
    code_buffer.bump = ctx.bumps.code_buffer;
    code_buffer.code_bump = ctx.bumps.code;

    Ok(())
}
