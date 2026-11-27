use anchor_lang::prelude::*;

#[error_code]
pub enum Error {
    #[msg("capacity must be non-zero and at most MAX_CODE_LEN")]
    CapacityOutOfRange,
    #[msg("code_buffer is already finalized")]
    CodeBufferFinalized,
    #[msg("code_buffer has not been finalized")]
    CodeBufferNotFinalized,
    #[msg("content hash does not match the expected value")]
    CodeBufferHashMismatch,
    #[msg("write extends past the end of the code account")]
    WriteOutOfBounds,
    #[msg("finalized length must be non-zero")]
    EmptyBytecode,
    #[msg("finalized length exceeds the staged code account")]
    LenExceedsStagedCode,
    #[msg("pot space must be non-zero and at most MAX_POT_LEN")]
    PotSpaceOutOfRange,

    /// `close_pot` was given an engine that does not own the Pot. Only an owner may debit an
    /// account's lamports, and a CPI to a program that never attempts it would return `Ok` while
    /// the Pot kept its rent.
    #[msg("engine does not own this Pot")]
    PotNotOwnedByEngine,

    /// `close_pot` named an address holding no account. Its rent cannot be reclaimed because there
    /// is nothing there, and reporting success would tell the caller otherwise.
    #[msg("no Pot at this address")]
    PotNotFound,

    #[msg("program data does not belong to this Kitchen")]
    InvalidProgramData,
    #[msg("only the Kitchen upgrade authority may administer execution fees")]
    NotFeeAuthority,
    #[msg("execution fee exceeds the caller's maximum")]
    ExecutionFeeExceedsMaximum,
    #[msg("execution fee payer has insufficient lamports")]
    ExecutionFeeNotPaid,
    #[msg("initial execution fee must be greater than zero")]
    ZeroInitialExecutionFee,
    #[msg("withdrawal exceeds the fees held above the config account's rent floor")]
    InsufficientFeeBalance,
}
