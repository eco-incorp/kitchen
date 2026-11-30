use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;

use crate::error::Error;
use crate::{CLOSE_ACCOUNT_DISCRIMINATOR, POT_SEED};

/// Returns an owner's Pot rent by CPI-ing the engine's `close_account`, signing for the Pot so
/// the engine will accept the close.
///
/// **The kitchen cannot do this itself.** Only an account's owner may debit its lamports, and a Pot
/// is owned by the engine — the same split that lets a program write it. Signing for the address is
/// not ownership: the kitchen can prove it derived the Pot and still cannot move a lamport out of
/// it. So the close is the engine's to perform and the kitchen's to authorize, which is exactly how
/// the two halves of a Pot are divided everywhere else.
///
/// The close instruction receives a signed Pot. Only this program can sign for that PDA, and it
/// signs only when `owner` authorized the close.
///
/// The Pot's contents are not read, checked, or preserved. Closing is unconditional on purpose —
/// storage a program wrote is that program's business, and a kitchen that refused to close a
/// non-empty Pot would be inventing a policy about bytes it is forbidden to interpret.
///
/// `salt` names which of the owner's Pots to close; the others are untouched.
///
/// Re-creating afterwards is `create_pot` at the same seed, which lands a fresh, zeroed account.
/// That is a different account in every sense that matters — nothing in this program treats a Pot
/// address as a cross-lifecycle trust anchor, for the
/// same reason a code buffer address is not one.
#[derive(Accounts)]
#[instruction(salt: [u8; 32])]
pub struct ClosePot<'info> {
    /// Seed material for the Pot, the destination for its rent, and the authorization for the
    /// close — all three, which is why it signs.
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: the engine that OWNS this Pot, chosen by the caller. Declared before `pot` so the
    /// constraints there can name it — Anchor evaluates fields in declaration order.
    pub engine_program: UncheckedAccount<'info>,
    /// CHECK: opaque storage this program never reads. Both preconditions live here, and both are
    /// this instruction's to enforce rather than the CPI's.
    ///
    /// **It must exist.** A derivation naming no live account would otherwise reach `close_account`
    /// and be refused there; checked here so a mistyped salt says so instead of reporting a rent
    /// reclaim that did not happen.
    ///
    /// **The engine must own it.** Note the two senses of "owner" meeting on one line below:
    /// `pot.owner` is Solana's — the PROGRAM that may mutate the account — while the `owner` field
    /// above is this kitchen's, the user who may act on the Pot. They are never the same value.
    /// The name follows the EVM Kitchen's, where a Pot's `owner` is likewise the user.
    ///
    /// Leaving the ownership check to the runtime is not enough: the runtime only
    /// refuses a program that *attempts* the debit, so pointing `engine_program` at anything that
    /// accepts arbitrary data and returns `Ok` would make the CPI succeed, this handler return
    /// `Ok`, and the caller believe the Pot was closed while it sits untouched with its rent. This
    /// instruction is the one making the promise, so it is the one that checks.
    #[account(
        mut,
        seeds = [POT_SEED, owner.key().as_ref(), &salt],
        bump,
        constraint = pot.lamports() > 0 @ Error::PotNotFound,
        constraint = pot.owner == engine_program.key @ Error::PotNotOwnedByEngine,
    )]
    pub pot: UncheckedAccount<'info>,
}

pub(crate) fn handler(ctx: Context<ClosePot>, salt: [u8; 32]) -> Result<()> {
    let pot = ctx.accounts.pot.to_account_info();
    let owner = ctx.accounts.owner.to_account_info();

    invoke_signed(
        &Instruction {
            program_id: ctx.accounts.engine_program.key(),
            accounts: vec![
                AccountMeta::new(pot.key(), true),
                AccountMeta::new(owner.key(), false),
            ],
            data: CLOSE_ACCOUNT_DISCRIMINATOR.to_vec(),
        },
        &[pot, owner, ctx.accounts.engine_program.to_account_info()],
        &[&[
            POT_SEED,
            ctx.accounts.owner.key().as_ref(),
            &salt,
            &[ctx.bumps.pot],
        ]],
    )?;

    Ok(())
}
