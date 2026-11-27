use anchor_lang::prelude::*;

use crate::error::Error;
use crate::{MAX_POT_LEN, POT_SEED};

/// Mints an owner's Pot: a PDA of *this* program, owned by the *engine*.
///
/// The split between those two is what makes the whole scheme work, and it is worth stating
/// plainly because the two words both sound like "owns":
///
///   - **Derivation** decides who may `invoke_signed` for the address. The runtime re-derives the
///     PDA from the seeds and the *calling program's* id, so only the kitchen can ever sign for a
///     Pot — see `cook`.
///   - **Ownership** (`owner = engine`) decides who may mutate the bytes. Solana admits
///     a data write only from the owning program, so only the engine can write a program's storage here.
///
/// The two are independent, which is why the kitchen can hand the engine an account it will never
/// itself be able to write. SPL's associated-token-account program does the same thing in the other
/// direction: it derives the ATA from its own id and assigns it to the Token program.
///
/// Ownership is fixed at creation. `system_instruction::assign` only works while the System Program
/// still owns an account, so once this returns with `owner = engine` there is no path back — no
/// later instruction of this program's, and no instruction of anyone else's, can repoint it.
///
/// One Pot per owner. Deliberately not `(owner, nonce)` like `CodeBuffer`: a nonce would make
/// the address un-derivable from the owner alone, which is the property that lets a caller find
/// their own storage with nothing but their pubkey. If per-program isolation is wanted later, the
/// discriminating seed should be the code hash rather than a counter, so the address still follows
/// from things the caller already holds.
///
/// `salt` is what lets one owner hold more than one Pot — the same role it plays in the EVM
/// kitchen's `deployPot(owner, salt)`. Nothing here privileges any particular value; there is no
/// default Pot, only the one a caller names.
///
/// `space` is fixed here and never grows: an engine-owned account cannot be `realloc`'d by this
/// program (that too is the owner's privilege), so a Pot that needs more room is a new Pot at a new
/// seed, not a resize. Pick it with that in mind.
#[derive(Accounts)]
#[instruction(salt: [u8; 32], space: u32)]
pub struct CreatePot<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: the engine that will OWN this Pot, chosen by the caller — the kitchen pins none, and
    /// deliberately validates nothing about it.
    ///
    /// An address with no program behind it is accepted and produces an unusable Pot: nothing can
    /// write it (only an owner may mutate account data) and nothing can close it (only an owner may
    /// debit its lamports), so its rent is stranded and `space` is already fixed forever. An
    /// `executable` constraint would catch that, and was deliberately not added — the loss is one
    /// Pot's rent, and the EVM side takes the same posture for the same reason. Choosing the wrong
    /// engine is the caller's business either way.
    pub engine_program: UncheckedAccount<'info>,
    /// CHECK: opaque storage. This program mints it and then can never read or write it — the
    /// engine owns the bytes, and their layout is the compiled program's business, not ours.
    /// Anchor's `init` fails loudly if the account already exists, which is the "fails cleanly on a
    /// Pot that exists" half of the acceptance criteria; `create_pot` is not idempotent.
    ///
    /// The range sits on the account whose size it decides. Anchor runs every field's
    /// deserialization — `init` included — before any `constraint`, so no position in this struct
    /// makes it a precondition of the allocation; a rejected `space` unwinds the whole instruction
    /// instead, which is what keeps a useless Pot from ever reaching the chain. The upper half is a
    /// floor for `MAX_POT_LEN` rather than the live check: at today's value it equals the runtime's
    /// own per-instruction allocation ceiling, which refuses anything larger first.
    #[account(
        init,
        payer = owner,
        owner = engine_program.key(),
        space = space as usize,
        seeds = [POT_SEED, owner.key().as_ref(), &salt],
        bump,
        constraint = space > 0 && space <= MAX_POT_LEN @ Error::PotSpaceOutOfRange,
    )]
    pub pot: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

pub(crate) fn handler(_ctx: Context<CreatePot>, _salt: [u8; 32], _space: u32) -> Result<()> {
    // Nothing to record. The bump is not stored because this program cannot store it *in* the Pot
    // (the engine owns those bytes) and a sibling metadata account would be a second rent charge
    // for something any client recomputes off chain. `init`'s bare `bump` above mints the Pot at its
    // CANONICAL bump and never at another; each cook passes that bump back and its seeds constraint
    // checks it with one `create_program_address`, where a search would cost an attempt per bump
    // below 255.
    Ok(())
}
