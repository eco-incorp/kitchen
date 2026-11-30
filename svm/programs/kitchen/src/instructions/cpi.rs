use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::POT_SEED;

/// Invokes the selected engine for `owner`,
/// signing for the Pot named by `pot_salt`.
///
/// **The engine is whoever the caller
/// passed.** The kitchen pins no engine: `engine_program`
/// is the CPI's target, so a caller chooses the
/// code their own Pot is signed for. What makes that
/// self-custody rather than a hole is that `owner` must
/// sign — the only party who can pick the
/// program is the party whose Pot and whose signature are at stake.
///
/// After the discriminator, the instruction carries `[owner
/// | salt | bump]`, the seeds for the
/// acting Pot under the Kitchen program. The Pot
/// is the last account and signs via `invoke_signed`.
/// That last account is outside the caller's
/// account list. Any occurrence within the caller's
/// account list also gains the Pot signature
/// and can be passed as writable storage.
///
/// Anchor already validated the Pot and bump. Use
/// the same bump for the instruction and signer seeds.
///
/// Shared by both cook transports: `code`
/// is the bytecode account for `execute_from_account` and
/// `None` for `execute`, whose program travels in `bytecode`.
///
/// The transaction must prepend
/// `ComputeBudgetInstruction::request_heap_frame` with
/// the heap its
/// engine's release states, or that engine fails the cook.
#[allow(clippy::too_many_arguments)]
pub(crate) fn cook<'info>(
    owner: &Signer<'info>,
    engine_program: &UncheckedAccount<'info>,
    pot: &UncheckedAccount<'info>,
    pot_salt: [u8; 32],
    pot_bump: u8,
    tail: &[AccountInfo<'info>],
    code: Option<AccountInfo<'info>>,
    discriminator: [u8; 8],
    bytecode: Vec<u8>,
) -> Result<()> {
    let pot_key = pot.key();

    // The discriminator and Pot header are followed
    // by program bytes only for an inline cook.
    let data = [
        discriminator.as_slice(),
        owner.key().as_ref(),
        &pot_salt,
        &[pot_bump],
        &bytecode,
    ]
    .concat();

    let metas: Vec<AccountMeta> = code
        .iter()
        .map(|account| AccountMeta::new_readonly(account.key(), false))
        .chain(tail.iter().map(|account| AccountMeta {
            pubkey: *account.key,
            // A Pot has no keypair, so this flag plus the seeds below is the only way it is ever
            // signed. Every other account keeps whatever the outer transaction gave it.
            is_signer: account.is_signer || *account.key == pot_key,
            is_writable: account.is_writable,
        }))
        // Last account in the
        // CPI, outside the caller's tail.
        .chain(std::iter::once(AccountMeta {
            pubkey: pot_key,
            is_signer: true,
            is_writable: false,
        }))
        .collect();

    let account_infos: Vec<AccountInfo> = code
        .into_iter()
        .chain(tail.iter().cloned())
        .chain(std::iter::once(pot.to_account_info()))
        .chain(std::iter::once(engine_program.to_account_info()))
        .collect();

    invoke_signed(
        &Instruction {
            program_id: engine_program.key(),
            accounts: metas,
            data,
        },
        &account_infos,
        &[&[POT_SEED, owner.key().as_ref(), &pot_salt, &[pot_bump]]],
    )?;

    Ok(())
}
