use anchor_lang::prelude::*;

use crate::{Error, ExecutionFeeConfig, ExecutionFeeSet, EXECUTION_FEE_SEED};

/// Only this Kitchen's current upgrade authority may initialize the canonical fee account.
/// Checking both the program's ProgramData pointer and its authority prevents initialization
/// with another program's authority. The authority can also sign through a governance CPI.
#[derive(Accounts)]
pub struct InitializeExecutionFee<'info> {
    pub authority: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(constraint = kitchen_program.programdata_address()? == Some(program_data.key()) @ Error::InvalidProgramData)]
    pub kitchen_program: Program<'info, crate::program::Kitchen>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ Error::NotFeeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    #[account(
        init,
        payer = payer,
        space = 8 + ExecutionFeeConfig::INIT_SPACE,
        seeds = [EXECUTION_FEE_SEED],
        bump,
    )]
    pub fee_config: Account<'info, ExecutionFeeConfig>,
    pub system_program: Program<'info, System>,
}

pub(crate) fn handler(ctx: Context<InitializeExecutionFee>, initial_fee: u64) -> Result<()> {
    require!(initial_fee > 0, Error::ZeroInitialExecutionFee);
    ctx.accounts.fee_config.execution_fee = initial_fee;

    emit!(ExecutionFeeSet { fee: initial_fee });

    Ok(())
}
