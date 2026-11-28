use anchor_lang::prelude::*;

/// Kitchen-wide flat execution fee in lamports. This PDA also receives the collected fees,
/// matching EVM's Kitchen treasury, and `withdraw_execution_fees` is what releases them — down to
/// the account's rent floor, never below it, because the same account is the config every cook
/// reads.
#[account]
#[derive(InitSpace)]
pub struct ExecutionFeeConfig {
    pub execution_fee: u64,
}

/// CodeBuffer metadata. The sibling code account contains exactly the finalized, hashed bytes.
///
/// Every field here is descriptive. The seeds
/// constraint is what proves the account's identity,
/// derived from instruction arguments rather than from these stored values.
#[account]
#[derive(InitSpace)]
pub struct CodeBuffer {
    pub owner: Pubkey,
    pub nonce: u64,
    pub content_sha256: [u8; 32],
    pub capacity: u32,
    pub len: u32,
    pub finalized: bool,
    pub bump: u8,
    pub code_bump: u8,
}
