use anchor_lang::prelude::*;

use crate::error::Error;
use crate::state::CodeBuffer;
use crate::{CODE_BUFFER_SEED, CODE_SEED};

/// Writes one chunk at `offset` into an unfinalized code account.
///
/// `Vec<u8>` is correct as an *instruction argument* — it is borsh-decoded from ~900 bytes of
/// transaction data. It would be wrong as an account field, where Anchor would copy the whole
/// bytecode in and out of the 32 KB BPF heap on every touch.
///
/// Chunks may land in any order and a write never touches `len`; `finalize_code_buffer` sets the
/// authoritative length and verifies the hash.
#[derive(Accounts)]
pub struct WriteCodeBuffer<'info> {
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
}

pub(crate) fn handler(ctx: Context<WriteCodeBuffer>, offset: u32, chunk: Vec<u8>) -> Result<()> {
    let code = ctx.accounts.code.to_account_info();
    let start = offset as usize;
    let end = start
        .checked_add(chunk.len())
        .ok_or(Error::WriteOutOfBounds)?;
    require!(end <= code.data_len(), Error::WriteOutOfBounds);

    code.try_borrow_mut_data()?[start..end].copy_from_slice(&chunk);

    Ok(())
}
