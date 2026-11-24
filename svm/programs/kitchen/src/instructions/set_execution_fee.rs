use anchor_lang::prelude::*;

use crate::{Error, ExecutionFeeConfig, ExecutionFeeSet, EXECUTION_FEE_SEED};

/// Fee administration follows the live upgrade authority, including authority rotations.
/// An immutable Kitchen (no upgrade authority) has an immutable execution fee as well.
#[derive(Accounts)]
pub struct SetExecutionFee<'info> {
    pub authority: Signer<'info>,
    #[account(constraint = kitchen_program.programdata_address()? == Some(program_data.key()) @ Error::InvalidProgramData)]
    pub kitchen_program: Program<'info, crate::program::Kitchen>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ Error::NotFeeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    #[account(mut, seeds = [EXECUTION_FEE_SEED], bump)]
    pub fee_config: Account<'info, ExecutionFeeConfig>,
}

pub(crate) fn handler(ctx: Context<SetExecutionFee>, fee: u64) -> Result<()> {
    ctx.accounts.fee_config.execution_fee = fee;

    emit!(ExecutionFeeSet { fee });

    Ok(())
}
