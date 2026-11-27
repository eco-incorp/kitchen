use anchor_lang::prelude::*;

use crate::{Error, ExecutionFeeConfig, ExecutionFeesWithdrawn, EXECUTION_FEE_SEED};

/// Collect the execution fees the config PDA has accumulated.
///
/// The same authority the fee setters use — the Kitchen's live upgrade authority — because the
/// party that can price a cook is the party that can collect for one, and an immutable Kitchen has
/// an immutable fee and no way to withdraw, which is the same statement.
///
/// A PULL: the config PDA keeps custody and collection is an explicit instruction. Pushing each fee
/// to a configured treasury instead would put an authority-set account on the COOK path, where a
/// destination that cannot receive makes every cook fail and nothing can route around it.
#[derive(Accounts)]
pub struct WithdrawExecutionFees<'info> {
    pub authority: Signer<'info>,
    #[account(constraint = kitchen_program.programdata_address()? == Some(program_data.key()) @ Error::InvalidProgramData)]
    pub kitchen_program: Program<'info, crate::program::Kitchen>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ Error::NotFeeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    #[account(mut, seeds = [EXECUTION_FEE_SEED], bump)]
    pub fee_config: Account<'info, ExecutionFeeConfig>,
    /// Where the lamports go. Unconstrained and not stored: a destination fixed in advance is a
    /// different design (a permissionless pull to a set treasury), and storing one here without
    /// that would only add state the authority can change anyway.
    /// It does have to be rent-exempt already, or the runtime refuses the transaction for leaving a
    /// credited account rent-paying.
    /// CHECK: any account may receive lamports; crediting one needs no ownership and no signature.
    #[account(mut)]
    pub recipient: UncheckedAccount<'info>,
}

/// Withdraw `amount` lamports, or everything above the rent floor when `amount` is `None`.
///
/// EVM's Kitchen takes no such sentinel, and the asymmetry is the floor: there "everything" is
/// `address(this).balance`, which the caller already holds, while here it is that balance minus a
/// minimum only the account's data length gives. Without `None` every sweep would re-derive the
/// floor client-side, and a stale derivation fails the withdrawal rather than rounding it.
pub(crate) fn handler(ctx: Context<WithdrawExecutionFees>, amount: Option<u64>) -> Result<()> {
    let fee_config = ctx.accounts.fee_config.to_account_info();

    // THE FLOOR IS THE POINT. Drain the account to zero and the runtime reaps it at the end of the
    // transaction — and this is the canonical config every cook reads, so the next cook fails on a
    // missing account rather than on a balance. `finalize_code_buffer` keeps the same invariant for
    // the code account it shrinks.
    let rent_floor = Rent::get()?.minimum_balance(fee_config.data_len());
    let withdrawable = fee_config.lamports().saturating_sub(rent_floor);
    let amount = amount.unwrap_or(withdrawable);
    require!(amount <= withdrawable, Error::InsufficientFeeBalance);
    if amount == 0 {
        return Ok(());
    }

    // Both sides are direct lamport moves: the kitchen owns the debited account, and crediting one
    // needs no ownership, so no System transfer is involved and the recipient may be any account.
    **fee_config.try_borrow_mut_lamports()? -= amount;
    **ctx
        .accounts
        .recipient
        .to_account_info()
        .try_borrow_mut_lamports()? += amount;

    emit!(ExecutionFeesWithdrawn {
        recipient: ctx.accounts.recipient.key(),
        amount,
    });

    Ok(())
}
