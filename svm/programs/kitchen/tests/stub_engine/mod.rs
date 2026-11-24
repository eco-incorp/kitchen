//! A stand-in engine for the Kitchen's suite, registered with litesvm as a builtin.
//!
//! The Kitchen names an engine per instruction and knows three things about it: the instruction it
//! CPIs for a cook that carries its program inline, the one for a cook whose program is a code
//! account, and the one that closes a Pot. This program answers those three and nothing else of a
//! real engine. A "program" here is a short run of commands, so a test can see what the Kitchen
//! handed over: the bytes, the accounts in their order, and the Pot it signed for.

use kitchen::{
    CLOSE_ACCOUNT_DISCRIMINATOR, EXECUTE_DISCRIMINATOR, EXECUTE_FROM_ACCOUNT_DISCRIMINATOR,
    POT_SEED,
};
use solana_program::instruction::InstructionError;
use solana_program::pubkey::Pubkey;
use solana_program_runtime::invoke_context::InvokeContext;

/// Answer the rest of the program as the return data, and stop.
pub const RETURN: u8 = 1;
/// The next byte is an index into the accounts the cook attached, and the one after it a length.
/// Write that many of the following bytes at the head of that account, and go on. An engine writes
/// only to an account that signed, so this fails `MissingRequiredSignature` on one that did not.
pub const WRITE: u8 = 2;
/// Answer the key of the first signer among the accounts the cook attached, and stop.
pub const SENDER: u8 = 3;
/// Answer the rest of the program as the return data, then fail with `Custom(0)`.
pub const FAIL: u8 = 4;

/// `owner | salt | bump`: what the Kitchen puts between the discriminator and an inline program.
const HEADER_LEN: usize = 32 + 32 + 1;

solana_program_runtime::declare_process_instruction!(StubEngine, 1, |invoke_context| {
    let data = invoke_context
        .transaction_context
        .get_current_instruction_context()?
        .get_instruction_data()
        .to_vec();
    let (discriminator, rest) = data
        .split_at_checked(8)
        .ok_or(InstructionError::InvalidInstructionData)?;
    if discriminator == CLOSE_ACCOUNT_DISCRIMINATOR {
        if !rest.is_empty() {
            return Err(InstructionError::InvalidInstructionData);
        }
        close(invoke_context)
    } else if discriminator == EXECUTE_DISCRIMINATOR {
        execute(invoke_context, rest, false)
    } else if discriminator == EXECUTE_FROM_ACCOUNT_DISCRIMINATOR {
        execute(invoke_context, rest, true)
    } else {
        Err(InstructionError::InvalidInstructionData)
    }
});

/// A cook. The last account is the Pot the Kitchen signed for, and the header says how to derive
/// it: a cook whose Pot is not that derivation, or is not signed, is refused. A staged cook's first
/// account is its program. Every account between is what the cook attached.
fn execute(
    invoke_context: &mut InvokeContext,
    rest: &[u8],
    staged: bool,
) -> Result<(), InstructionError> {
    let (program_id, answer, outcome) = run(invoke_context, rest, staged)?;
    if let Some(answer) = answer {
        invoke_context
            .transaction_context
            .set_return_data(program_id, answer)?;
    }
    outcome
}

/// Runs a cook's program against its accounts: the program that ran, what it answered, and how it
/// ended.
#[allow(clippy::type_complexity)]
fn run(
    invoke_context: &InvokeContext,
    rest: &[u8],
    staged: bool,
) -> Result<(Pubkey, Option<Vec<u8>>, Result<(), InstructionError>), InstructionError> {
    let instruction_context = invoke_context
        .transaction_context
        .get_current_instruction_context()?;
    let (header, inline) = rest
        .split_at_checked(HEADER_LEN)
        .ok_or(InstructionError::InvalidInstructionData)?;
    let pot_index = instruction_context
        .get_number_of_instruction_accounts()
        .checked_sub(1)
        .ok_or(InstructionError::MissingAccount)?;
    if staged && (!inline.is_empty() || pot_index == 0) {
        return Err(InstructionError::InvalidInstructionData);
    }
    let derived = Pubkey::create_program_address(
        &[POT_SEED, &header[..32], &header[32..64], &header[64..]],
        &Pubkey::new_from_array(kitchen::ID.to_bytes()),
    )
    .map_err(|_| InstructionError::InvalidSeeds)?;
    if derived.to_bytes()
        != instruction_context
            .get_key_of_instruction_account(pot_index)?
            .to_bytes()
    {
        return Err(InstructionError::InvalidSeeds);
    }
    if !instruction_context.is_instruction_account_signer(pot_index)? {
        return Err(InstructionError::MissingRequiredSignature);
    }

    let first = u16::from(staged);
    let program = if staged {
        instruction_context
            .try_borrow_instruction_account(0)?
            .get_data()
            .to_vec()
    } else {
        inline.to_vec()
    };
    let program_id = *instruction_context.get_program_key()?;
    let mut rest = program.as_slice();
    while let Some((command, operand)) = rest.split_first() {
        match *command {
            RETURN => return Ok((program_id, Some(operand.to_vec()), Ok(()))),
            WRITE => {
                let [index, len, after @ ..] = operand else {
                    return Err(InstructionError::InvalidInstructionData);
                };
                let (bytes, after) = after
                    .split_at_checked(usize::from(*len))
                    .ok_or(InstructionError::InvalidInstructionData)?;
                let target = first + u16::from(*index);
                if target >= pot_index {
                    return Err(InstructionError::MissingAccount);
                }
                if !instruction_context.is_instruction_account_signer(target)? {
                    return Err(InstructionError::MissingRequiredSignature);
                }
                instruction_context
                    .try_borrow_instruction_account(target)?
                    .get_data_mut()?
                    .get_mut(..bytes.len())
                    .ok_or(InstructionError::AccountDataTooSmall)?
                    .copy_from_slice(bytes);
                rest = after;
            }
            SENDER => {
                for index in first..pot_index {
                    if instruction_context.is_instruction_account_signer(index)? {
                        let key = *instruction_context.get_key_of_instruction_account(index)?;
                        return Ok((program_id, Some(key.to_bytes().to_vec()), Ok(())));
                    }
                }
                return Err(InstructionError::MissingRequiredSignature);
            }
            FAIL => {
                return Ok((
                    program_id,
                    Some(operand.to_vec()),
                    Err(InstructionError::Custom(0)),
                ));
            }
            _ => return Err(InstructionError::InvalidInstructionData),
        }
    }
    Ok((program_id, None, Ok(())))
}

/// Closes the Pot in account 0 into account 1. The Pot has to have signed, which only the Kitchen
/// can make it do, and the runtime refuses the debit unless this program owns it.
fn close(invoke_context: &mut InvokeContext) -> Result<(), InstructionError> {
    let instruction_context = invoke_context
        .transaction_context
        .get_current_instruction_context()?;
    if instruction_context.get_number_of_instruction_accounts() != 2 {
        return Err(InstructionError::InvalidInstructionData);
    }
    if !instruction_context.is_instruction_account_signer(0)? {
        return Err(InstructionError::MissingRequiredSignature);
    }
    let lamports = {
        let mut pot = instruction_context.try_borrow_instruction_account(0)?;
        let lamports = pot.get_lamports();
        if lamports == 0 {
            return Err(InstructionError::UninitializedAccount);
        }
        pot.set_lamports(0)?;
        pot.set_data_length(0)?;
        pot.set_owner(Pubkey::default().as_ref())?;
        lamports
    };
    let mut owner = instruction_context.try_borrow_instruction_account(1)?;
    owner.checked_add_lamports(lamports)
}
