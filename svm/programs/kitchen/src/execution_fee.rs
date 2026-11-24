use anchor_lang::prelude::*;
use anchor_lang::system_program::{transfer, Transfer};

use crate::{Error, ExecutionFeeConfig, EXECUTION_FEE_SEED};

/// Common, mandatory accounts for both cook transports. These accounts are not inserted into
/// the engine's account list: a program's account indices and its caller keep their meanings.
#[derive(Accounts)]
pub struct ExecutionFee<'info> {
    /// Canonical Kitchen-owned configuration and fee treasury. It must be initialized even when
    /// the fee is zero; omitting it or supplying a zero-fee lookalike cannot bypass payment.
    #[account(mut, seeds = [EXECUTION_FEE_SEED], bump)]
    pub fee_config: Account<'info, ExecutionFeeConfig>,
    /// Explicit SOL payer, which may be the Pot owner or a separate sponsor. A positive fee uses
    /// a System Program transfer, so the payer must be system-owned with no account data.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

impl<'info> ExecutionFee<'info> {
    pub(crate) fn charge(&self, max_execution_fee: u64) -> Result<()> {
        let fee = self.fee_config.execution_fee;
        // Solana has no msg.value. The signed instruction's cap is the caller's payment consent,
        // so an administrator cannot raise the fee after signing and debit an unbounded amount.
        require!(fee <= max_execution_fee, Error::ExecutionFeeExceedsMaximum);
        if fee == 0 {
            return Ok(());
        }
        require!(self.payer.lamports() >= fee, Error::ExecutionFeeNotPaid);
        transfer(
            CpiContext::new(
                self.system_program.key(),
                Transfer {
                    from: self.payer.to_account_info(),
                    to: self.fee_config.to_account_info(),
                },
            ),
            fee,
        )
    }
}

/// Emitted by both fee-administration instructions, which is why it lives here rather than inside
/// either of them.
#[event]
pub struct ExecutionFeeSet {
    pub fee: u64,
}

/// Emitted by the withdrawal, which is the other half of the same fee interface.
#[event]
pub struct ExecutionFeesWithdrawn {
    pub recipient: Pubkey,
    pub amount: u64,
}
