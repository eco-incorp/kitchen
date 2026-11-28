use anchor_lang::prelude::*;
use solana_sha256_hasher::hash;

use crate::error::Error;
use crate::state::CodeBuffer;
use crate::{CODE_BUFFER_SEED, CODE_SEED};

/// Seals a staged code buffer: verifies `sha256(code[0..len])` against the caller's expected hash,
/// shrinks the code account to exactly `len`, refunds the freed rent, and stamps the metadata.
///
/// The shrink is what makes the content pin honest. The engine is handed the code account's whole
/// data, so any byte left past `len` would be
/// reachable by the program and outside the hash. After
/// the shrink there are no such bytes: the account IS the hashed image, and a program ends where
/// the account does.
///
/// The hash gate makes finalize attest *content*, not just length: a finalize racing a straggler
/// write fails loudly with state unchanged, and is retried. Finalization is permanent within a
/// lifecycle; the recompile path is close → re-create.
#[derive(Accounts)]
pub struct FinalizeCodeBuffer<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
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

pub(crate) fn handler(
    ctx: Context<FinalizeCodeBuffer>,
    len: u32,
    expected_sha256: [u8; 32],
) -> Result<()> {
    require!(len > 0, Error::EmptyBytecode);

    let code = ctx.accounts.code.to_account_info();
    let len = len as usize;
    require!(len <= code.data_len(), Error::LenExceedsStagedCode);

    let computed_sha256 = hash(&code.try_borrow_data()?[0..len]).to_bytes();
    require!(
        computed_sha256 == expected_sha256,
        Error::CodeBufferHashMismatch
    );

    code.resize(len)?;

    // The debit side is a program-owned account, and crediting the owner needs no ownership,
    // so the refund is a direct lamport move rather than a system transfer.
    let surplus = code
        .lamports()
        .saturating_sub(Rent::get()?.minimum_balance(len));
    if surplus > 0 {
        **code.try_borrow_mut_lamports()? -= surplus;
        **ctx
            .accounts
            .owner
            .to_account_info()
            .try_borrow_mut_lamports()? += surplus;
    }

    let code_buffer = &mut ctx.accounts.code_buffer;
    code_buffer.len = len as u32;
    code_buffer.content_sha256 = computed_sha256;
    code_buffer.finalized = true;

    Ok(())
}
