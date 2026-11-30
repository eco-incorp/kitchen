//! End-to-end suite for the Kitchen loader, driving the real `kitchen.so` under litesvm with a
//! stand-in engine (`stub_engine`): the Kitchen names its engine per instruction, and what it
//! hands that engine is what these tests read.

mod fees;
mod stub_engine;

use anchor_lang::{
    AccountDeserialize, AccountSerialize, AnchorDeserialize, InstructionData, Space, ToAccountMetas,
};
use kitchen::{CODE_BUFFER_SEED, CODE_SEED, GROWTH_STEP, MAX_CODE_LEN, MAX_POT_LEN, POT_SEED};
use litesvm::types::{FailedTransactionMetadata, TransactionResult};
use litesvm::LiteSVM;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_keypair::Keypair;
use solana_program::instruction::{AccountMeta, Instruction};
use solana_program::pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;

const KITCHEN_SO: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../target/deploy/kitchen.so"
);

/// Answers the 32-byte word 50.
const PROGRAM: &[u8] = &[
    stub_engine::RETURN,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    50,
];

/// Writes four bytes at the head of the FIRST attached account. Under `cook` that account is the
/// tail's slot 0, which the test attaches as the owner's Pot.
const SSTORE_PROGRAM: &[u8] = &[stub_engine::WRITE, 0, 4, 0xDE, 0xAD, 0xBE, 0xEF];

/// Answers the first in-list signer's pubkey.
const MSG_SENDER_PROGRAM: &[u8] = &[stub_engine::SENDER];

/// Answers `0xAA 0xBB 0xCC` and fails with `ProgramError::Custom(0)`.
const REVERT_PROGRAM: &[u8] = &[stub_engine::FAIL, 0xAA, 0xBB, 0xCC];

/// Where this suite loads the engine. The kitchen pins no engine — every instruction that needs
/// one takes it — so this address is the test's own choice rather than a contract. Spelled as
/// bytes rather than base58 to make that obvious.
const ENGINE: Pubkey = Pubkey::new_from_array([7u8; 32]);
/// A second address the same engine is loaded at, for the tests that need two.
const OTHER_ENGINE: Pubkey = Pubkey::new_from_array([9u8; 32]);
/// An upgradeable program that is not the Kitchen, for the tests that hand the fee instructions
/// another program's ProgramData. It is the Kitchen's binary at an address that is not the
/// Kitchen's.
const FOREIGN_PROGRAM: Pubkey = Pubkey::new_from_array([11u8; 32]);

fn setup() -> (LiteSVM, Keypair) {
    let (mut svm, payer) = setup_with_initial_fee();
    // Non-fee suites explicitly exercise the admin's free-execution setting. Initialization
    // itself always starts with a positive fee, covered by the fee tests.
    send(&mut svm, &payer, &[set_fee_ix(&payer.pubkey(), 0)]).unwrap();
    (svm, payer)
}

fn setup_with_initial_fee() -> (LiteSVM, Keypair) {
    let (mut svm, payer) = setup_without_fee_config();
    send(&mut svm, &payer, &[initialize_fee_ix(&payer.pubkey())]).unwrap();
    (svm, payer)
}

fn setup_without_fee_config() -> (LiteSVM, Keypair) {
    let mut svm = LiteSVM::new();
    svm.add_builtin(ENGINE, stub_engine::StubEngine::vm);
    // The same engine at a second address, so a test can tell "which engine" apart from "an engine".
    svm.add_builtin(OTHER_ENGINE, stub_engine::StubEngine::vm);
    svm.add_program_from_file(kitchen::ID, KITCHEN_SO).unwrap();
    svm.add_program_from_file(FOREIGN_PROGRAM, KITCHEN_SO)
        .unwrap();
    let payer = Keypair::new();
    svm.airdrop(&payer.pubkey(), 10_000_000_000).unwrap();
    set_upgrade_authority(&mut svm, kitchen::ID, Some(payer.pubkey()));
    (svm, payer)
}

fn program_data_pda(program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[program.as_ref()],
        &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
    )
    .0
}

fn set_upgrade_authority(svm: &mut LiteSVM, program: Pubkey, authority: Option<Pubkey>) {
    // LiteSVM loads immutable programs. Populate the loader's ProgramData authority for the
    // administration tests, leaving its slot and ELF unchanged. Bincode layout: u32 variant,
    // u64 slot, u8 Option tag, then the optional 32-byte authority (45-byte reserved header).
    let address = program_data_pda(&program);
    let mut data = svm.get_account(&address).unwrap();
    assert_eq!(&data.data[..4], &3_u32.to_le_bytes());
    data.data[12] = authority.is_some().into();
    data.data[13..45].copy_from_slice(authority.unwrap_or_default().as_ref());
    svm.set_account(address, data).unwrap();
}

fn fee_config_pda() -> Pubkey {
    Pubkey::find_program_address(&[kitchen::EXECUTION_FEE_SEED], &kitchen::ID).0
}

fn initialize_fee_ix(authority: &Pubkey) -> Instruction {
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::InitializeExecutionFee {
            authority: *authority,
            payer: *authority,
            kitchen_program: kitchen::ID,
            program_data: program_data_pda(&kitchen::ID),
            fee_config: fee_config_pda(),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: kitchen::instruction::InitializeExecutionFee {
            initial_fee: 25_000,
        }
        .data(),
    }
}

fn set_fee_ix(authority: &Pubkey, fee: u64) -> Instruction {
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::SetExecutionFee {
            authority: *authority,
            kitchen_program: kitchen::ID,
            program_data: program_data_pda(&kitchen::ID),
            fee_config: fee_config_pda(),
        }
        .to_account_metas(None),
        data: kitchen::instruction::SetExecutionFee { fee }.data(),
    }
}

fn fee_accounts(payer: &Pubkey) -> kitchen::accounts::ExecutionFee {
    kitchen::accounts::ExecutionFee {
        fee_config: fee_config_pda(),
        payer: *payer,
        system_program: anchor_lang::system_program::ID,
    }
}

fn sha256(bytes: &[u8]) -> [u8; 32] {
    solana_program::hash::hash(bytes).to_bytes()
}

/// A cook's transaction requests the heap frame its engine needs. The stand-in needs none; the
/// request stays so each transaction keeps the shape a real cook has.
fn heap_frame() -> Instruction {
    ComputeBudgetInstruction::request_heap_frame(256 * 1024)
}

// The Anchor error name (e.g. "CapacityOutOfRange") only appears in the program's logs — `err.err`
// is a bare `TransactionError` carrying just the numeric code (e.g. `Custom(6000)`).
fn failure_contains(err: &FailedTransactionMetadata, needle: &str) -> bool {
    err.meta.logs.iter().any(|line| line.contains(needle))
}

fn code_buffer_pda(owner: &Pubkey, nonce: u64) -> Pubkey {
    Pubkey::find_program_address(
        &[CODE_BUFFER_SEED, owner.as_ref(), &nonce.to_le_bytes()],
        &kitchen::ID,
    )
    .0
}

fn code_pda(code_buffer: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[CODE_SEED, code_buffer.as_ref()], &kitchen::ID).0
}

#[allow(clippy::result_large_err)]
fn send(svm: &mut LiteSVM, signer: &Keypair, ixs: &[Instruction]) -> TransactionResult {
    let tx = Transaction::new_signed_with_payer(
        ixs,
        Some(&signer.pubkey()),
        &[signer],
        svm.latest_blockhash(),
    );
    svm.send_transaction(tx)
}

fn create_ix(owner: &Pubkey, nonce: u64, capacity: u32) -> Instruction {
    let code_buffer = code_buffer_pda(owner, nonce);
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::CreateCodeBuffer {
            owner: *owner,
            code_buffer,
            code: code_pda(&code_buffer),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: kitchen::instruction::CreateCodeBuffer { nonce, capacity }.data(),
    }
}

#[test]
fn create_buffer_provisions_both_accounts() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = code_buffer_pda(&owner, 0);

    send(&mut svm, &payer, &[create_ix(&owner, 0, 4096)]).unwrap();

    let metadata = svm.get_account(&code_buffer).unwrap();
    assert_eq!(metadata.owner, kitchen::ID);
    assert_eq!(metadata.data.len(), 8 + kitchen::CodeBuffer::INIT_SPACE);

    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(code.owner, kitchen::ID);
    // 4096 fits inside one growth step, so the code account is fully sized already.
    assert_eq!(code.data.len(), 4096);
    assert!(code.data.iter().all(|byte| *byte == 0));
}

#[test]
fn create_buffer_caps_the_first_step_at_one_growth_step() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = code_buffer_pda(&owner, 1);

    send(&mut svm, &payer, &[create_ix(&owner, 1, 40_000)]).unwrap();

    assert_eq!(
        svm.get_account(&code_pda(&code_buffer)).unwrap().data.len(),
        GROWTH_STEP as usize
    );
}

#[test]
fn create_buffer_rejects_zero_capacity() {
    let (mut svm, payer) = setup();
    let err = send(&mut svm, &payer, &[create_ix(&payer.pubkey(), 2, 0)]).unwrap_err();
    assert!(
        failure_contains(&err, "CapacityOutOfRange"),
        "{:?}",
        err.err
    );
}

#[test]
fn create_buffer_rejects_capacity_past_the_maximum() {
    let (mut svm, payer) = setup();
    let err = send(
        &mut svm,
        &payer,
        &[create_ix(&payer.pubkey(), 3, MAX_CODE_LEN + 1)],
    )
    .unwrap_err();
    assert!(
        failure_contains(&err, "CapacityOutOfRange"),
        "{:?}",
        err.err
    );
}

#[test]
fn create_buffer_tolerates_a_dust_prefund() {
    // The PDA address is derivable by anyone, so a stray lamport deposit must not grief init.
    use solana_account::Account;
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = code_buffer_pda(&owner, 4);
    svm.set_account(
        code_pda(&code_buffer),
        Account {
            lamports: 1_000,
            data: vec![],
            owner: anchor_lang::system_program::ID,
            executable: false,
            rent_epoch: 0,
        },
    )
    .unwrap();

    send(&mut svm, &payer, &[create_ix(&owner, 4, 512)]).unwrap();
    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(code.owner, kitchen::ID);
    assert_eq!(code.data.len(), 512);
}

fn grow_ix(owner: &Pubkey, nonce: u64) -> Instruction {
    let code_buffer = code_buffer_pda(owner, nonce);
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::GrowCodeBuffer {
            owner: *owner,
            code_buffer,
            code: code_pda(&code_buffer),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: kitchen::instruction::GrowCodeBuffer {}.data(),
    }
}

/// Grow instructions per transaction. A buffer at [`MAX_CODE_LEN`] needs ~103 of them, which fits
/// neither the ~1232-byte transaction limit nor a default compute budget, so the grows are batched
/// rather than sent as one instruction list.
const GROWS_PER_TX: usize = 16;

/// Drives create plus enough grow steps to reach `capacity`, across `1 + ceil(steps / GROWS_PER_TX)`
/// transactions.
fn stage_to_capacity(svm: &mut LiteSVM, payer: &Keypair, nonce: u64, capacity: u32) -> Pubkey {
    let owner = payer.pubkey();
    let steps = capacity.div_ceil(GROWTH_STEP);
    let grows = vec![grow_ix(&owner, nonce); steps as usize - 1];

    send(svm, payer, &[create_ix(&owner, nonce, capacity)]).unwrap();
    grows.chunks(GROWS_PER_TX).for_each(|batch| {
        let instructions: Vec<Instruction> =
            std::iter::once(ComputeBudgetInstruction::set_compute_unit_limit(1_400_000))
                .chain(batch.iter().cloned())
                .collect();
        // Every batch is byte-identical, so without a fresh blockhash the second one signs to the
        // same transaction as the first and is rejected as already processed.
        svm.expire_blockhash();
        send(svm, payer, &instructions).unwrap();
    });

    code_buffer_pda(&owner, nonce)
}

#[test]
fn grow_buffer_reaches_capacity_across_several_steps() {
    let (mut svm, payer) = setup();
    let capacity = 3 * GROWTH_STEP;
    let code_buffer = stage_to_capacity(&mut svm, &payer, 10, capacity);

    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(code.data.len(), capacity as usize);
    assert!(code.data.iter().all(|byte| *byte == 0));
}

#[test]
fn grow_buffer_is_a_no_op_at_capacity() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = code_buffer_pda(&owner, 11);
    send(&mut svm, &payer, &[create_ix(&owner, 11, 512)]).unwrap();

    // Already at capacity — an extra grow must succeed and change nothing.
    send(&mut svm, &payer, &[grow_ix(&owner, 11)]).unwrap();
    assert_eq!(
        svm.get_account(&code_pda(&code_buffer)).unwrap().data.len(),
        512
    );
}

#[test]
fn grow_buffer_rejects_a_foreign_authority() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    send(&mut svm, &payer, &[create_ix(&owner, 12, 40_000)]).unwrap();

    let intruder = Keypair::new();
    svm.airdrop(&intruder.pubkey(), 1_000_000_000).unwrap();
    // The intruder signs, but passes the victim's code buffer and code accounts.
    let code_buffer = code_buffer_pda(&owner, 12);
    let ix = Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::GrowCodeBuffer {
            owner: intruder.pubkey(),
            code_buffer,
            code: code_pda(&code_buffer),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: kitchen::instruction::GrowCodeBuffer {}.data(),
    };
    let err = send(&mut svm, &intruder, &[ix]).unwrap_err();
    assert!(failure_contains(&err, "ConstraintSeeds"), "{:?}", err.err);
}

#[test]
fn grow_buffer_rejects_a_finalized_buffer() {
    // No `finalize_code_buffer` instruction exists yet (that's a later task), so force the finalized
    // state directly through Anchor's own (de)serialization rather than hand-rolling the bytes.
    use solana_account::Account;
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    send(&mut svm, &payer, &[create_ix(&owner, 13, 512)]).unwrap();

    let code_buffer = code_buffer_pda(&owner, 13);
    let account = svm.get_account(&code_buffer).unwrap();
    let mut buffer_state =
        kitchen::CodeBuffer::try_deserialize(&mut account.data.as_slice()).unwrap();
    buffer_state.finalized = true;
    let mut data = Vec::new();
    buffer_state.try_serialize(&mut data).unwrap();
    svm.set_account(
        code_buffer,
        Account {
            lamports: account.lamports,
            data,
            owner: account.owner,
            executable: account.executable,
            rent_epoch: account.rent_epoch,
        },
    )
    .unwrap();

    let err = send(&mut svm, &payer, &[grow_ix(&owner, 13)]).unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferFinalized"),
        "{:?}",
        err.err
    );
}

fn write_ix(owner: &Pubkey, nonce: u64, offset: u32, chunk: &[u8]) -> Instruction {
    let code_buffer = code_buffer_pda(owner, nonce);
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::WriteCodeBuffer {
            owner: *owner,
            code_buffer,
            code: code_pda(&code_buffer),
        }
        .to_account_metas(None),
        data: kitchen::instruction::WriteCodeBuffer {
            offset,
            chunk: chunk.to_vec(),
        }
        .data(),
    }
}

#[test]
fn write_buffer_lands_chunks_at_their_offsets() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = code_buffer_pda(&owner, 20);
    send(&mut svm, &payer, &[create_ix(&owner, 20, 64)]).unwrap();

    // Out of order, to prove writes are offset-addressed rather than sequential.
    send(
        &mut svm,
        &payer,
        &[
            write_ix(&owner, 20, 8, &[0xBB; 4]),
            write_ix(&owner, 20, 0, &[0xAA; 4]),
        ],
    )
    .unwrap();

    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(&code.data[0..4], &[0xAA; 4]);
    assert_eq!(&code.data[4..8], &[0x00; 4]);
    assert_eq!(&code.data[8..12], &[0xBB; 4]);
}

#[test]
fn write_buffer_accepts_an_empty_chunk() {
    // `offset + 0 <= data_len` holds for any in-range offset, so an empty write is a no-op rather
    // than an error — a client draining a chunk queue need not special-case the tail.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = code_buffer_pda(&owner, 24);
    send(&mut svm, &payer, &[create_ix(&owner, 24, 64)]).unwrap();
    send(&mut svm, &payer, &[write_ix(&owner, 24, 0, PROGRAM)]).unwrap();

    send(&mut svm, &payer, &[write_ix(&owner, 24, 4, &[])]).unwrap();

    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(&code.data[0..PROGRAM.len()], PROGRAM);
}

#[test]
fn write_buffer_rejects_a_chunk_past_the_end() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    send(&mut svm, &payer, &[create_ix(&owner, 21, 64)]).unwrap();

    let err = send(&mut svm, &payer, &[write_ix(&owner, 21, 62, &[0xFF; 4])]).unwrap_err();
    assert!(failure_contains(&err, "WriteOutOfBounds"), "{:?}", err.err);
}

#[test]
fn write_buffer_rejects_a_chunk_past_data_len_but_within_capacity() {
    // `write_buffer_rejects_a_chunk_past_the_end` uses capacity == GROWTH_STEP, where
    // code.data_len() and code buffer.capacity coincide, so it cannot catch a regression that
    // bounds-checked against capacity instead of the account's live length. A capacity above one
    // growth step, left un-grown by `create_ix` alone, separates the two: the offset below lands
    // past data_len() but still under capacity.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    send(&mut svm, &payer, &[create_ix(&owner, 23, 2 * GROWTH_STEP)]).unwrap();

    let code_buffer = code_buffer_pda(&owner, 23);
    let code_len = svm.get_account(&code_pda(&code_buffer)).unwrap().data.len();
    assert_eq!(code_len, GROWTH_STEP as usize);

    let err = send(
        &mut svm,
        &payer,
        &[write_ix(&owner, 23, GROWTH_STEP, &[0xFF; 4])],
    )
    .unwrap_err();
    assert!(failure_contains(&err, "WriteOutOfBounds"), "{:?}", err.err);
}

#[test]
fn write_buffer_rejects_a_foreign_authority() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    send(&mut svm, &payer, &[create_ix(&owner, 22, 64)]).unwrap();

    let intruder = Keypair::new();
    svm.airdrop(&intruder.pubkey(), 1_000_000_000).unwrap();
    let code_buffer = code_buffer_pda(&owner, 22);
    let ix = Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::WriteCodeBuffer {
            owner: intruder.pubkey(),
            code_buffer,
            code: code_pda(&code_buffer),
        }
        .to_account_metas(None),
        data: kitchen::instruction::WriteCodeBuffer {
            offset: 0,
            chunk: vec![0xFF; 4],
        }
        .data(),
    };
    let err = send(&mut svm, &intruder, &[ix]).unwrap_err();
    assert!(failure_contains(&err, "ConstraintSeeds"), "{:?}", err.err);
}

fn finalize_ix(owner: &Pubkey, nonce: u64, len: u32, expected_sha256: [u8; 32]) -> Instruction {
    let code_buffer = code_buffer_pda(owner, nonce);
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::FinalizeCodeBuffer {
            owner: *owner,
            code_buffer,
            code: code_pda(&code_buffer),
        }
        .to_account_metas(None),
        data: kitchen::instruction::FinalizeCodeBuffer {
            len,
            expected_sha256,
        }
        .data(),
    }
}

/// create → grow to capacity → write PROGRAM at 0 → finalize. Returns the metadata PDA.
fn stage(svm: &mut LiteSVM, payer: &Keypair, nonce: u64, capacity: u32) -> Pubkey {
    let owner = payer.pubkey();
    let code_buffer = stage_to_capacity(svm, payer, nonce, capacity);
    send(svm, payer, &[write_ix(&owner, nonce, 0, PROGRAM)]).unwrap();
    send(
        svm,
        payer,
        &[finalize_ix(
            &owner,
            nonce,
            PROGRAM.len() as u32,
            sha256(PROGRAM),
        )],
    )
    .unwrap();

    code_buffer
}

#[test]
fn finalize_shrinks_the_code_account_to_exactly_the_program() {
    // The complete account is the hashed image; no bytes outside the hash are forwarded.
    let (mut svm, payer) = setup();
    let code_buffer = stage(&mut svm, &payer, 30, 4096);

    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(code.data.len(), PROGRAM.len());
    assert_eq!(code.data, PROGRAM);
    assert_eq!(sha256(&code.data), sha256(PROGRAM));
}

#[test]
fn finalize_stamps_the_metadata() {
    let (mut svm, payer) = setup();
    let code_buffer = stage(&mut svm, &payer, 31, 4096);

    let account = svm.get_account(&code_buffer).unwrap();
    let metadata = kitchen::CodeBuffer::try_deserialize(&mut account.data.as_slice()).unwrap();
    assert!(metadata.finalized);
    assert_eq!(metadata.len, PROGRAM.len() as u32);
    assert_eq!(metadata.content_sha256, sha256(PROGRAM));
}

#[test]
fn finalize_refunds_the_rent_freed_by_the_shrink() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = stage_to_capacity(&mut svm, &payer, 32, 4096);
    send(&mut svm, &payer, &[write_ix(&owner, 32, 0, PROGRAM)]).unwrap();

    let before = svm.get_balance(&owner).unwrap();
    send(
        &mut svm,
        &payer,
        &[finalize_ix(
            &owner,
            32,
            PROGRAM.len() as u32,
            sha256(PROGRAM),
        )],
    )
    .unwrap();

    // Shrinking 4096 bytes down to 8 frees far more rent than the transaction fee costs.
    assert!(svm.get_balance(&owner).unwrap() > before);

    // The refund must leave exactly the rent-exempt minimum behind, not merely "some surplus".
    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(
        code.lamports,
        svm.minimum_balance_for_rent_exemption(PROGRAM.len())
    );
}

#[test]
fn finalize_rejects_a_mismatched_hash_and_leaves_the_buffer_unsealed() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage_to_capacity(&mut svm, &payer, 33, 4096);
    send(&mut svm, &payer, &[write_ix(&owner, 33, 0, PROGRAM)]).unwrap();

    let err = send(
        &mut svm,
        &payer,
        &[finalize_ix(&owner, 33, PROGRAM.len() as u32, [0xAB; 32])],
    )
    .unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferHashMismatch"),
        "{:?}",
        err.err
    );

    // The failed seal left it unsealed, not half-sealed — the honest hash still works.
    send(
        &mut svm,
        &payer,
        &[finalize_ix(
            &owner,
            33,
            PROGRAM.len() as u32,
            sha256(PROGRAM),
        )],
    )
    .unwrap();
}

#[test]
fn finalize_rejects_zero_length() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage_to_capacity(&mut svm, &payer, 34, 4096);

    let err = send(&mut svm, &payer, &[finalize_ix(&owner, 34, 0, sha256(&[]))]).unwrap_err();
    assert!(failure_contains(&err, "EmptyBytecode"), "{:?}", err.err);
}

#[test]
fn finalize_rejects_a_length_past_the_staged_account() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage_to_capacity(&mut svm, &payer, 35, 64);

    let err = send(
        &mut svm,
        &payer,
        &[finalize_ix(&owner, 35, 65, sha256(PROGRAM))],
    )
    .unwrap_err();
    assert!(
        failure_contains(&err, "LenExceedsStagedCode"),
        "{:?}",
        err.err
    );
}

#[test]
fn finalize_accepts_len_equal_to_the_staged_account_length() {
    // Every other finalize test stages a code account strictly larger than PROGRAM, leaving the
    // `len <= code.data_len()` boundary itself unexercised. Capacity == PROGRAM.len() makes the
    // staged account exactly as long as the finalize length, hitting the boundary on the nose.
    let (mut svm, payer) = setup();
    let code_buffer = stage(&mut svm, &payer, 38, PROGRAM.len() as u32);

    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(code.data.len(), PROGRAM.len());
    assert_eq!(code.data, PROGRAM);
}

#[test]
fn finalize_rejects_a_second_finalize_on_an_already_sealed_buffer() {
    // A re-finalize with a shorter `len` would re-shrink the code account and re-stamp
    // `content_sha256` after a third party had already pinned the first hash — the
    // `!code_buffer.finalized` constraint must reject it outright, regardless of the arguments.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage(&mut svm, &payer, 39, 4096);

    // Otherwise this would be byte-identical to the finalize inside `stage` and litesvm would
    // reject it as AlreadyProcessed before the program even runs.
    svm.expire_blockhash();
    let err = send(
        &mut svm,
        &payer,
        &[finalize_ix(
            &owner,
            39,
            PROGRAM.len() as u32,
            sha256(PROGRAM),
        )],
    )
    .unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferFinalized"),
        "{:?}",
        err.err
    );
}

#[test]
fn write_is_refused_after_finalize() {
    // A sealed code buffer is immutable: `cook` trusts the pin, so a post-finalize write would let the
    // owner swap the bytecode out from under an executor that already verified the hash.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage(&mut svm, &payer, 36, 4096);

    let err = send(&mut svm, &payer, &[write_ix(&owner, 36, 0, &[0xFF; 2])]).unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferFinalized"),
        "{:?}",
        err.err
    );
}

#[test]
fn finalize_rejects_a_foreign_authority() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage_to_capacity(&mut svm, &payer, 37, 4096);
    send(&mut svm, &payer, &[write_ix(&owner, 37, 0, PROGRAM)]).unwrap();

    let intruder = Keypair::new();
    svm.airdrop(&intruder.pubkey(), 1_000_000_000).unwrap();
    let code_buffer = code_buffer_pda(&owner, 37);
    let ix = Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::FinalizeCodeBuffer {
            owner: intruder.pubkey(),
            code_buffer,
            code: code_pda(&code_buffer),
        }
        .to_account_metas(None),
        data: kitchen::instruction::FinalizeCodeBuffer {
            len: PROGRAM.len() as u32,
            expected_sha256: sha256(PROGRAM),
        }
        .data(),
    };
    let err = send(&mut svm, &intruder, &[ix]).unwrap_err();
    assert!(failure_contains(&err, "ConstraintSeeds"), "{:?}", err.err);
}

fn expected_word(value: u64) -> Vec<u8> {
    let mut word = vec![0u8; 32];
    word[24..].copy_from_slice(&value.to_be_bytes());
    word
}

fn cook_from_account_ix(owner: &Pubkey, nonce: u64, pin: Option<[u8; 32]>) -> Instruction {
    salted_cook_from_account_ix(owner, nonce, PRIMARY, pin)
}

/// `cook_from_account` signs for exactly one Pot, so the salt names which — the same shape as the
/// EVM, where a cook runs in one Pot's storage because it is that Pot the call lands on.
fn salted_cook_from_account_ix(
    owner: &Pubkey,
    nonce: u64,
    pot_salt: [u8; 32],
    pin: Option<[u8; 32]>,
) -> Instruction {
    let code_buffer = code_buffer_pda(owner, nonce);
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::CookFromAccount {
            owner: *owner,
            code_buffer,
            code: code_pda(&code_buffer),
            engine_program: ENGINE,
            pot: salted_pot_pda(owner, pot_salt),
            fee: fee_accounts(owner),
        }
        .to_account_metas(None),
        data: kitchen::instruction::CookFromAccount {
            pot_salt,
            pot_bump: salted_pot_bump(owner, pot_salt),
            pin,
            max_execution_fee: 0,
        }
        .data(),
    }
}

/// Run the same program through the Kitchen's inline transport to compare with `cook_from_account`.
fn inline_execute(svm: &mut LiteSVM, payer: &Keypair) -> Vec<u8> {
    send(
        svm,
        payer,
        &[
            heap_frame(),
            salted_cook_ix(&payer.pubkey(), PRIMARY, PROGRAM),
        ],
    )
    .unwrap()
    .return_data
    .data
}

#[test]
fn cook_runs_the_staged_bytecode_matching_inline() {
    let (mut svm, payer) = setup();
    stage(&mut svm, &payer, 40, 4096);

    let cooked = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            cook_from_account_ix(&payer.pubkey(), 40, None),
        ],
    )
    .unwrap()
    .return_data
    .data;

    assert_eq!(cooked, expected_word(50));
    assert_eq!(cooked, inline_execute(&mut svm, &payer));
}

/// Deploy-time compatibility stages, seals and cooks in one transaction, so its buffer never outlives
/// the simulation that created it.
#[test]
fn one_transaction_stages_seals_and_cooks_matching_inline() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let pin = sha256(PROGRAM);

    let cooked = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            create_ix(&owner, 39, PROGRAM.len() as u32),
            write_ix(&owner, 39, 0, PROGRAM),
            finalize_ix(&owner, 39, PROGRAM.len() as u32, pin),
            cook_from_account_ix(&owner, 39, Some(pin)),
        ],
    )
    .unwrap()
    .return_data
    .data;

    assert_eq!(cooked, expected_word(50));
    assert_eq!(cooked, inline_execute(&mut svm, &payer));
}

#[test]
fn cook_runs_a_buffer_grown_past_one_step() {
    let (mut svm, payer) = setup();
    stage(&mut svm, &payer, 41, 3 * GROWTH_STEP);

    let cooked = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            cook_from_account_ix(&payer.pubkey(), 41, None),
        ],
    )
    .unwrap()
    .return_data
    .data;
    assert_eq!(cooked, expected_word(50));
}

#[test]
fn cook_honors_a_correct_content_pin() {
    let (mut svm, payer) = setup();
    stage(&mut svm, &payer, 42, 4096);

    let cooked = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            cook_from_account_ix(&payer.pubkey(), 42, Some(sha256(PROGRAM))),
        ],
    )
    .unwrap()
    .return_data
    .data;
    assert_eq!(cooked, expected_word(50));
}

#[test]
fn cook_rejects_a_wrong_content_pin() {
    let (mut svm, payer) = setup();
    stage(&mut svm, &payer, 43, 4096);

    let err = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            cook_from_account_ix(&payer.pubkey(), 43, Some([0xAB; 32])),
        ],
    )
    .unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferHashMismatch"),
        "{:?}",
        err.err
    );
}

#[test]
fn cook_refuses_an_unfinalized_buffer() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage_to_capacity(&mut svm, &payer, 44, 4096);
    send(&mut svm, &payer, &[write_ix(&owner, 44, 0, PROGRAM)]).unwrap();

    let err = send(
        &mut svm,
        &payer,
        &[heap_frame(), cook_from_account_ix(&owner, 44, None)],
    )
    .unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferNotFinalized"),
        "{:?}",
        err.err
    );
}

/// The kitchen pins no engine, so a cook goes wherever it is pointed — this is the inversion of an
/// earlier `cook_rejects_an_impostor_engine`, and the property is now the opposite one. Pointing it
/// at a program that is not an engine fails on the CPI (the kitchen's own id has no `execute`
/// discriminator), which is the caller's mistake surfacing rather than a constraint the kitchen
/// enforces.
///
/// What keeps that from being a hole is `owner`'s signature: the only party who can aim a cook
/// is the party whose Pot is signed for it. `cook_from_account_requires_the_authoritys_signature`
/// is the test that matters now.
#[test]
fn cook_goes_to_whichever_engine_it_is_given() {
    let (mut svm, payer) = setup();
    stage(&mut svm, &payer, 45, 4096);

    // Retarget by key, not by positional index: adding a field to `Cook` before `engine_program`
    // would silently point an index-based swap at the wrong account and void the test.
    let mut ix = cook_from_account_ix(&payer.pubkey(), 45, None);
    ix.accounts
        .iter_mut()
        .find(|meta| meta.pubkey == ENGINE)
        .expect("cook must pass the engine program")
        .pubkey = kitchen::ID;

    // No `ConstraintAddress` — nothing checks the address any more. It reaches the CPI and fails
    // there, because the kitchen is not an engine.
    let err = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap_err();
    assert!(
        !format!("{:?}", err.err).contains("ConstraintAddress"),
        "the engine is still address-constrained: {:?}",
        err.err
    );
}

/// A Pot is owned by the engine `create_pot` was handed, not by anything the kitchen decides.
#[test]
fn a_pot_is_owned_by_the_engine_create_pot_was_given() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let other = [3u8; 32];

    send(&mut svm, &payer, &[create_pot_ix(&owner, 64)]).unwrap();
    send(
        &mut svm,
        &payer,
        &[create_pot_owned_by(&owner, other, 64, OTHER_ENGINE)],
    )
    .unwrap();

    assert_eq!(svm.get_account(&pot_pda(&owner)).unwrap().owner, ENGINE);
    assert_eq!(
        svm.get_account(&salted_pot_pda(&owner, other))
            .unwrap()
            .owner,
        OTHER_ENGINE,
        "the Pot must be owned by the engine it was created with"
    );
}

/// `close_pot` must be given the engine that owns the Pot, and the kitchen checks it rather than
/// relying on the CPI to fail. The runtime only refuses a program that *attempts* the debit, so a
/// CPI target that accepts arbitrary data and returns `Ok` would leave this instruction reporting a
/// close that never happened.
#[test]
fn close_pot_needs_the_engine_that_owns_the_pot() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();

    send(&mut svm, &payer, &[create_pot_ix(&owner, 64)]).unwrap();
    let pot = pot_pda(&owner);
    let funded = svm.get_account(&pot).unwrap().lamports;

    let mut ix = close_pot_ix(&owner);
    ix.accounts
        .iter_mut()
        .find(|meta| meta.pubkey == ENGINE)
        .expect("close_pot must pass the engine program")
        .pubkey = OTHER_ENGINE;

    let err = send(&mut svm, &payer, &[ix]).unwrap_err();
    assert!(
        failure_contains(&err, "PotNotOwnedByEngine"),
        "expected the kitchen to refuse a non-owning engine, got {:?}",
        err.err
    );
    assert_eq!(svm.get_account(&pot).unwrap().lamports, funded);
}

#[test]
fn cook_surfaces_a_staged_programs_revert_as_custom_zero() {
    // A staged program's own failure reaches the caller as the engine's `Custom(0)`, carrying the
    // program's data — the loader does not obscure a program's own failure.
    //
    // Note on what this does NOT prove: Solana fixes the reported error at the innermost failing
    // instruction, so `cook` writing `.map_err(|_| SomeKitchenError)?` around the `invoke` would
    // still surface `Custom(0)` here. Verified by introducing exactly that regression — the test
    // stayed green. Error propagation across the CPI is a runtime guarantee, not something this
    // (or any transaction-level) assertion can pin. What it does pin is the caller-visible
    // contract, and it is the only test that drives a failing program through `cook` at all.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let nonce = 48;

    stage_to_capacity(&mut svm, &payer, nonce, 4096);
    send(
        &mut svm,
        &payer,
        &[write_ix(&owner, nonce, 0, REVERT_PROGRAM)],
    )
    .unwrap();
    send(
        &mut svm,
        &payer,
        &[finalize_ix(
            &owner,
            nonce,
            REVERT_PROGRAM.len() as u32,
            sha256(REVERT_PROGRAM),
        )],
    )
    .unwrap();

    let failure = send(
        &mut svm,
        &payer,
        &[heap_frame(), cook_from_account_ix(&owner, nonce, None)],
    )
    .unwrap_err();

    assert!(
        format!("{:?}", failure.err).contains("Custom(0)"),
        "expected the engine's Custom(0), got {:?}",
        failure.err
    );
    assert_eq!(failure.meta.return_data.data, [0xAA, 0xBB, 0xCC]);
}

#[test]
fn cook_rejects_a_foreign_code_account() {
    // The whole "no stored pointer needs validating" claim rests on `code`'s seeds, and `code` is
    // an UncheckedAccount — a dropped seeds line would fail open and silently. Substituting
    // another code buffer's finalized code account must be rejected on derivation, not executed.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage(&mut svm, &payer, 56, 4096);
    let victim = stage(&mut svm, &payer, 57, 4096);

    // Keep code buffer 56's metadata (so the content pin still matches) but point `code` at 57's.
    let mut ix = cook_from_account_ix(&owner, 56, Some(sha256(PROGRAM)));
    let own_code = code_pda(&code_buffer_pda(&owner, 56));
    ix.accounts
        .iter_mut()
        .find(|meta| meta.pubkey == own_code)
        .expect("cook must pass its own code account")
        .pubkey = code_pda(&victim);

    let err = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap_err();
    assert!(failure_contains(&err, "ConstraintSeeds"), "{:?}", err.err);
}

#[test]
fn cook_requires_the_authority_to_sign() {
    // The reversal of the old `cook_is_permissionless`, and the reason is the Pot.
    //
    // While `cook` carried no owner of its own, letting a stranger run a finalized code buffer was
    // harmless — the same latitude as inline `execute`. Signing for the owner's Pot ends that.
    // The engine addresses accounts by INDEX, and the whole `remaining_accounts` tail is the
    // caller's to supply, so a stranger could run the victim's own bytecode against substituted
    // accounts at a moment of their choosing, with the victim's Pot signed. `pin` is no answer: it
    // fixes the code, and the substitution is in the accounts.
    let (mut svm, payer) = setup();
    stage(&mut svm, &payer, 46, 4096);

    let stranger = Keypair::new();
    svm.airdrop(&stranger.pubkey(), 1_000_000_000).unwrap();

    // The stranger names the payer as owner but cannot produce their signature. Building the
    // transaction is itself the refusal — `Cook` now declares `owner` a `Signer`, so the
    // instruction demands a signature the stranger does not have.
    let refused = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        send(
            &mut svm,
            &stranger,
            &[
                heap_frame(),
                cook_from_account_ix(&payer.pubkey(), 46, None),
            ],
        )
    }));
    assert!(
        refused.map_or(true, |outcome| outcome.is_err()),
        "a stranger must not be able to cook another owner's code_buffer",
    );

    // The owner's own cook still works, so the assertion above is about the signature and not
    // about the code buffer being unrunnable.
    let cooked = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            cook_from_account_ix(&payer.pubkey(), 46, None),
        ],
    )
    .unwrap()
    .return_data
    .data;
    assert_eq!(cooked, expected_word(50));
}

#[test]
fn cook_forwards_remaining_accounts_as_the_engine_tail() {
    // Every other cook_* test drives an empty remaining_accounts, so [code, ..tail] and [code]
    // are indistinguishable to the engine — a regression that reversed the chain order, dropped
    // the tail, or hardcoded is_signer: false would pass unnoticed. A non-empty tail closes that
    // gap: the stand-in answers the first in-list signer, so pinning its result to a specific
    // signer proves the tail's privilege bits and ordering survive the CPI intact.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage_to_capacity(&mut svm, &payer, 47, 4096);
    send(
        &mut svm,
        &payer,
        &[write_ix(&owner, 47, 0, MSG_SENDER_PROGRAM)],
    )
    .unwrap();
    send(
        &mut svm,
        &payer,
        &[finalize_ix(
            &owner,
            47,
            MSG_SENDER_PROGRAM.len() as u32,
            sha256(MSG_SENDER_PROGRAM),
        )],
    )
    .unwrap();

    let tail_signer = Keypair::new();
    svm.airdrop(&tail_signer.pubkey(), 1_000_000_000).unwrap();
    let tail_writable = Pubkey::new_unique();

    let mut ix = cook_from_account_ix(&owner, 47, None);
    ix.accounts
        .push(AccountMeta::new_readonly(tail_signer.pubkey(), true));
    ix.accounts.push(AccountMeta::new(tail_writable, false));

    let tx = Transaction::new_signed_with_payer(
        &[heap_frame(), ix],
        Some(&payer.pubkey()),
        &[&payer, &tail_signer],
        svm.latest_blockhash(),
    );
    let cooked = svm.send_transaction(tx).unwrap().return_data.data;

    assert_eq!(cooked, tail_signer.pubkey().as_ref());
}

fn close_ix(owner: &Pubkey, nonce: u64, expected_sha256: Option<[u8; 32]>) -> Instruction {
    let code_buffer = code_buffer_pda(owner, nonce);
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::CloseCodeBuffer {
            owner: *owner,
            code_buffer,
            code: code_pda(&code_buffer),
        }
        .to_account_metas(None),
        data: kitchen::instruction::CloseCodeBuffer { expected_sha256 }.data(),
    }
}

fn is_reaped(svm: &LiteSVM, address: &Pubkey) -> bool {
    svm.get_account(address).is_none_or(|account| {
        account.owner == anchor_lang::system_program::ID && account.data.is_empty()
    })
}

#[test]
fn close_reaps_both_accounts_and_refunds() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = stage(&mut svm, &payer, 50, 4096);

    let before = svm.get_balance(&owner).unwrap();
    send(&mut svm, &payer, &[close_ix(&owner, 50, None)]).unwrap();

    assert!(is_reaped(&svm, &code_buffer));
    assert!(is_reaped(&svm, &code_pda(&code_buffer)));
    assert!(svm.get_balance(&owner).unwrap() > before);
}

#[test]
fn close_checked_rejects_a_wrong_pin_then_accepts_the_right_one() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let code_buffer = stage(&mut svm, &payer, 51, 4096);

    let err = send(&mut svm, &payer, &[close_ix(&owner, 51, Some([0x00; 32]))]).unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferHashMismatch"),
        "{:?}",
        err.err
    );
    assert!(!is_reaped(&svm, &code_buffer));

    send(
        &mut svm,
        &payer,
        &[close_ix(&owner, 51, Some(sha256(PROGRAM)))],
    )
    .unwrap();
    assert!(is_reaped(&svm, &code_buffer));
    assert!(is_reaped(&svm, &code_pda(&code_buffer)));
}

#[test]
fn close_checked_with_zero_pin_succeeds_only_while_unsealed() {
    // An unfinalized code buffer's stored hash is all-zeros, so a zero pin means "close only while
    // unsealed" — it must succeed against an unfinalized code buffer and fail against a finalized one,
    // where content_sha256 is the real program hash.
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();

    let unsealed_buffer = stage_to_capacity(&mut svm, &payer, 54, 4096);
    send(&mut svm, &payer, &[close_ix(&owner, 54, Some([0u8; 32]))]).unwrap();
    assert!(is_reaped(&svm, &unsealed_buffer));
    assert!(is_reaped(&svm, &code_pda(&unsealed_buffer)));

    let sealed_buffer = stage(&mut svm, &payer, 55, 4096);
    let err = send(&mut svm, &payer, &[close_ix(&owner, 55, Some([0u8; 32]))]).unwrap_err();
    assert!(
        failure_contains(&err, "CodeBufferHashMismatch"),
        "{:?}",
        err.err
    );
    assert!(!is_reaped(&svm, &sealed_buffer));
}

#[test]
fn close_then_recreate_at_the_same_nonce_is_the_recompile_path() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage(&mut svm, &payer, 52, 4096);
    send(&mut svm, &payer, &[close_ix(&owner, 52, None)]).unwrap();

    // Same nonce, fresh lifecycle. litesvm's blockhash never auto-advances, so without expiring
    // it the create instruction below would be byte-identical to the one already in this test's
    // history and litesvm would reject it as AlreadyProcessed before the program even runs — a
    // harness artifact of resubmitting the same bytes, not a code buffer-lifecycle concern.
    svm.expire_blockhash();
    stage(&mut svm, &payer, 52, 4096);
    let cooked = send(
        &mut svm,
        &payer,
        &[heap_frame(), cook_from_account_ix(&owner, 52, None)],
    )
    .unwrap()
    .return_data
    .data;
    assert_eq!(cooked, expected_word(50));
}

#[test]
fn close_rejects_a_foreign_authority() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    stage(&mut svm, &payer, 53, 4096);

    let intruder = Keypair::new();
    svm.airdrop(&intruder.pubkey(), 1_000_000_000).unwrap();
    let code_buffer = code_buffer_pda(&owner, 53);
    let ix = Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::CloseCodeBuffer {
            owner: intruder.pubkey(),
            code_buffer,
            code: code_pda(&code_buffer),
        }
        .to_account_metas(None),
        data: kitchen::instruction::CloseCodeBuffer {
            expected_sha256: None,
        }
        .data(),
    };
    let err = send(&mut svm, &intruder, &[ix]).unwrap_err();
    assert!(failure_contains(&err, "ConstraintSeeds"), "{:?}", err.err);
}

#[test]
fn finalize_at_max_code_len_fits_the_compute_budget() {
    // MAX_CODE_LEN is justified by "finalize's sha256 fits in one transaction's compute budget" —
    // this is the only test that stages a program at that size, so it is the one place the claim
    // gets checked.
    // Chunks are bounded by the ~1232-byte transaction limit; 900 bytes of payload is comfortable.
    const CHUNK: usize = 900;
    /// The most a transaction can request.
    const TX_COMPUTE_LIMIT: u32 = 1_400_000;
    /// What finalize is expected to cost at [`MAX_CODE_LEN`] — 531,110 CU measured, with room for
    /// ordinary drift and still far enough below the 1,400,000 a transaction can request to catch a
    /// change that made hashing materially dearer per byte.
    const FINALIZE_CU_BUDGET: u64 = 900_000;
    /// Below this, the number is not a measurement of hashing a megabyte.
    const FINALIZE_CU_FLOOR: u64 = 100_000;

    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    // `setup`'s 10 SOL does not cover rent exemption on a 1 MiB account (~7.3 SOL) with room to
    // spare, and a test whose binding constraint is the payer's balance cannot be evidence about
    // compute. Fund it so the CU assertions below are what actually hold.
    svm.airdrop(&owner, 100_000_000_000).unwrap();

    // Position-dependent, not zeros. A code buffer is allocated zeroed and `grow_code_buffer`
    // zero-extends, so a program of zeros hashes to what an untouched buffer hashes to — every
    // `write_code_buffer` below could be deleted and both the finalize hash gate and the trailing
    // comparison would still pass. 251 is prime, so the pattern does not align with `CHUNK`.
    let program: Vec<u8> = (0..MAX_CODE_LEN as usize)
        .map(|index| (index % 251) as u8)
        .collect();
    stage_to_capacity(&mut svm, &payer, 60, MAX_CODE_LEN);

    program
        .chunks(CHUNK)
        .enumerate()
        .for_each(|(index, chunk)| {
            let offset = (index * CHUNK) as u32;
            send(&mut svm, &payer, &[write_ix(&owner, 60, offset, chunk)]).unwrap();
        });

    let metadata = send(
        &mut svm,
        &payer,
        &[
            ComputeBudgetInstruction::set_compute_unit_limit(TX_COMPUTE_LIMIT),
            finalize_ix(&owner, 60, MAX_CODE_LEN, sha256(&program)),
        ],
    )
    .unwrap();
    let consumed = metadata.compute_units_consumed;

    // The claim MAX_CODE_LEN rests on: the whole program hashes inside one transaction. The
    // ceiling itself needs no assertion — exceeding the requested limit fails the transaction, so
    // the `send(...).unwrap()` above *is* that check. What needs asserting is the margin, because
    // a change that made hashing materially dearer per byte would still land under the ceiling
    // while spending the headroom this cap was chosen for.
    assert!(
        consumed < FINALIZE_CU_BUDGET,
        "finalize consumed {consumed} CU, past the {FINALIZE_CU_BUDGET} this size is expected to cost"
    );
    // And a floor, against the measurement rather than the cost: a simulator reporting zero would
    // satisfy every upper bound above while proving nothing was measured at all.
    assert!(
        consumed > FINALIZE_CU_FLOOR,
        "finalize consumed only {consumed} CU — too little to be hashing {MAX_CODE_LEN} bytes"
    );

    let code_buffer = code_buffer_pda(&owner, 60);
    let code = svm.get_account(&code_pda(&code_buffer)).unwrap();
    assert_eq!(code.data.len(), MAX_CODE_LEN as usize);
    assert_eq!(sha256(&code.data), sha256(&program));
}

/// The salt used by every test that does not care about an owner holding more than one Pot.
/// Nothing privileges it — it is one address among 2^256, and the kitchen has no notion of a
/// default or primary Pot.
const PRIMARY: [u8; 32] = [0; 32];

fn pot_pda(owner: &Pubkey) -> Pubkey {
    salted_pot_pda(owner, PRIMARY)
}

fn salted_pot_pda(owner: &Pubkey, salt: [u8; 32]) -> Pubkey {
    Pubkey::find_program_address(&[POT_SEED, owner.as_ref(), &salt], &kitchen::ID).0
}

/// The canonical bump `create_pot` mints `(owner, salt)`'s Pot at, which every cook passes.
fn salted_pot_bump(owner: &Pubkey, salt: [u8; 32]) -> u8 {
    Pubkey::find_program_address(&[POT_SEED, owner.as_ref(), &salt], &kitchen::ID).1
}

fn create_pot_ix(owner: &Pubkey, space: u32) -> Instruction {
    salted_create_pot_ix(owner, PRIMARY, space)
}

/// Mints a Pot owned by `engine` rather than the suite's default.
fn create_pot_owned_by(owner: &Pubkey, salt: [u8; 32], space: u32, engine: Pubkey) -> Instruction {
    let mut ix = salted_create_pot_ix(owner, salt, space);
    // By key, not by index — adding a field before `engine_program` would silently point an
    // index-based swap at the wrong account and void the test.
    ix.accounts
        .iter_mut()
        .find(|meta| meta.pubkey == ENGINE)
        .expect("create_pot must pass the engine program")
        .pubkey = engine;

    ix
}

fn salted_create_pot_ix(owner: &Pubkey, salt: [u8; 32], space: u32) -> Instruction {
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::CreatePot {
            owner: *owner,
            engine_program: ENGINE,
            pot: salted_pot_pda(owner, salt),
            system_program: anchor_lang::system_program::ID,
        }
        .to_account_metas(None),
        data: kitchen::instruction::CreatePot { salt, space }.data(),
    }
}

/// Stages `code` under `nonce` instead of the default `PROGRAM`.
fn stage_code(svm: &mut LiteSVM, payer: &Keypair, nonce: u64, code: &[u8]) -> Pubkey {
    let owner = payer.pubkey();
    let code_buffer = stage_to_capacity(svm, payer, nonce, code.len() as u32);
    send(svm, payer, &[write_ix(&owner, nonce, 0, code)]).unwrap();
    send(
        svm,
        payer,
        &[finalize_ix(&owner, nonce, code.len() as u32, sha256(code))],
    )
    .unwrap();
    code_buffer
}

/// The whole point of the feature: a cooked program writes the owner's own Pot, and the bytes
/// survive the transaction.
///
/// Asserted by reading the account back rather than by the instruction succeeding — `cook` returns
/// the engine's return data, which a program that only writes leaves empty either way, so a green
/// transaction proves nothing about whether the write landed.
#[test]
fn a_cooked_program_writes_its_authoritys_pot() {
    let (mut svm, payer) = setup();
    let pot = pot_pda(&payer.pubkey());
    send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 64)]).unwrap();

    // Minted by the kitchen, owned by the ENGINE — the split that makes the Pot writable by the
    // engine and signable by the loader, and neither by the other.
    let account = svm.get_account(&pot).unwrap();
    assert_eq!(account.owner, ENGINE);
    assert_eq!(account.data.len(), 64);
    assert_eq!(&account.data[..4], &[0u8; 4]);

    stage_code(&mut svm, &payer, 70, SSTORE_PROGRAM);
    let mut cook = cook_from_account_ix(&payer.pubkey(), 70, None);
    // The Pot rides in the engine's user tail at index 0. It is attached UNSIGNED here: only the
    // kitchen can sign for it, and it does so through `invoke_signed` inside `cook`.
    cook.accounts.push(AccountMeta::new(pot, false));

    send(&mut svm, &payer, &[heap_frame(), cook]).unwrap();

    assert_eq!(
        &svm.get_account(&pot).unwrap().data[..4],
        &[0xDE, 0xAD, 0xBE, 0xEF],
        "the cooked program's write must persist in the Pot",
    );
}

/// A Pot is derivable from the owner's pubkey alone — the addressability half of the feature.
#[test]
fn a_pot_address_matches_an_offchain_derivation() {
    let (mut svm, payer) = setup();
    send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 32)]).unwrap();

    // Spelled out rather than via the helper: the seed order is the client-side contract, and a
    // helper asserting against itself would survive any change to it.
    let (expected, _bump) =
        Pubkey::find_program_address(&[b"pot", payer.pubkey().as_ref(), &[0u8; 32]], &kitchen::ID);
    assert!(
        svm.get_account(&expected).is_some(),
        "the derived address must hold the Pot"
    );
}

/// `create_pot` is not idempotent: a second call on a live Pot fails rather than resetting it.
#[test]
fn create_pot_fails_cleanly_on_an_existing_pot() {
    let (mut svm, payer) = setup();
    send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 32)]).unwrap();
    assert!(
        send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 32)]).is_err(),
        "re-creating a live Pot must fail, not silently wipe it",
    );
}

/// A Pot is created at its final size and can never be resized — `realloc` belongs to the owning
/// program, which is the engine — so a `space` outside the range has to be refused here or never.
///
/// The two ends are refused by different layers, and the test says which. `MAX_POT_LEN` is the
/// runtime's own per-instruction allocation ceiling, so anything larger is stopped by the
/// allocation itself; the constraint's upper half only becomes the live check if that constant is
/// ever lowered. And because Anchor runs every `init` before any `constraint`, what keeps a
/// zero-length Pot off the chain is the instruction unwinding rather than the check's position —
/// asserted below on the address itself.
#[test]
fn create_pot_refuses_a_space_outside_the_allowed_range() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();

    let empty = send(&mut svm, &payer, &[create_pot_ix(&owner, 0)]).unwrap_err();
    assert!(
        failure_contains(&empty, "PotSpaceOutOfRange"),
        "{:?}",
        empty.err,
    );

    let oversized = send(&mut svm, &payer, &[create_pot_ix(&owner, MAX_POT_LEN + 1)]).unwrap_err();
    assert!(
        failure_contains(&oversized, "realloc limited to"),
        "{:?}",
        oversized.err,
    );

    assert!(is_reaped(&svm, &pot_pda(&owner)), "no Pot may survive");
    send(&mut svm, &payer, &[create_pot_ix(&owner, MAX_POT_LEN)]).unwrap();
}

/// A signed Pot must never become `msg.sender`. An engine takes the caller from the FIRST signer
/// in its account list, and `cook` marks the Pot signed wherever the caller already placed it
/// rather than moving it into a slot of its own — so a caller's own keypair signer sitting ahead of
/// the Pot is what a cooked program sees.
#[test]
fn a_tail_signer_ahead_of_the_pot_keeps_msg_sender() {
    let (mut svm, payer) = setup();
    let pot = pot_pda(&payer.pubkey());
    send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 32)]).unwrap();
    stage_code(&mut svm, &payer, 71, MSG_SENDER_PROGRAM);

    let tail_signer = Keypair::new();
    svm.airdrop(&tail_signer.pubkey(), 1_000_000_000).unwrap();

    let mut ix = cook_from_account_ix(&payer.pubkey(), 71, None);
    ix.accounts
        .push(AccountMeta::new_readonly(tail_signer.pubkey(), true));
    // Attached unsigned and behind the keypair signer: the signer flag `cook` adds must not move
    // the Pot forward in the scan.
    ix.accounts.push(AccountMeta::new(pot, false));

    let tx = Transaction::new_signed_with_payer(
        &[heap_frame(), ix],
        Some(&payer.pubkey()),
        &[&payer, &tail_signer],
        svm.latest_blockhash(),
    );
    let cooked = svm.send_transaction(tx).unwrap().return_data.data;

    assert_eq!(
        cooked,
        tail_signer.pubkey().as_ref(),
        "the caller must be the caller's signer, not the Pot at {pot}",
    );
}

fn close_pot_ix(owner: &Pubkey) -> Instruction {
    salted_close_pot_ix(owner, PRIMARY)
}

fn salted_close_pot_ix(owner: &Pubkey, salt: [u8; 32]) -> Instruction {
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::ClosePot {
            owner: *owner,
            engine_program: ENGINE,
            pot: salted_pot_pda(owner, salt),
        }
        .to_account_metas(None),
        data: kitchen::instruction::ClosePot { salt }.data(),
    }
}

/// The point of the instruction: the rent comes back. Asserted on the owner's balance rather
/// than on the account vanishing, since only the lamports are the user-visible outcome.
#[test]
fn close_pot_returns_the_rent_to_its_authority() {
    let (mut svm, payer) = setup();
    let pot = pot_pda(&payer.pubkey());

    send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 64)]).unwrap();
    let rent = svm.get_account(&pot).unwrap().lamports;
    assert!(rent > 0, "a freshly minted Pot must hold rent");
    let before = svm.get_account(&payer.pubkey()).unwrap().lamports;

    send(&mut svm, &payer, &[close_pot_ix(&payer.pubkey())]).unwrap();

    let after = svm.get_account(&payer.pubkey()).unwrap().lamports;
    assert!(
        after > before,
        "closing must credit the owner: {before} -> {after}"
    );
    assert!(
        svm.get_account(&pot)
            .is_none_or(|account| account.lamports == 0),
        "the Pot must be left with no lamports"
    );
}

/// The address becomes reusable immediately, including later in the same transaction.
#[test]
fn a_pot_can_be_recreated_after_being_closed() {
    for same_transaction in [false, true] {
        let (mut svm, payer) = setup();
        let owner = payer.pubkey();
        let pot = pot_pda(&owner);
        send(&mut svm, &payer, &[create_pot_ix(&owner, 64)]).unwrap();
        let close = close_pot_ix(&owner);
        let recreate = create_pot_ix(&owner, 128);
        if same_transaction {
            send(&mut svm, &payer, &[close, recreate]).unwrap();
        } else {
            send(&mut svm, &payer, &[close]).unwrap();
            send(&mut svm, &payer, &[recreate]).unwrap();
        }

        let account = svm.get_account(&pot).unwrap();
        assert_eq!(account.owner, ENGINE);
        assert_eq!(
            account.data.len(),
            128,
            "the re-created Pot takes its own space"
        );
        assert_eq!(&account.data[..4], &[0u8; 4], "and arrives zeroed");
    }
}

/// A Pot is closable by its owner and nobody else. The seeds bind the address to whoever signs,
/// so a stranger cannot even name someone else's Pot in this instruction — the derivation fails
/// before the engine is reached.
#[test]
fn close_pot_refuses_a_stranger() {
    let (mut svm, victim) = setup();
    let stranger = Keypair::new();
    svm.airdrop(&stranger.pubkey(), 10_000_000_000).unwrap();

    send(&mut svm, &victim, &[create_pot_ix(&victim.pubkey(), 64)]).unwrap();
    let pot = pot_pda(&victim.pubkey());
    let funded = svm.get_account(&pot).unwrap().lamports;

    // The victim's Pot, named explicitly, with the stranger signing.
    let mut ix = close_pot_ix(&stranger.pubkey());
    // By key, not by index, for the same reason the other retargets are.
    let own = salted_pot_pda(&stranger.pubkey(), PRIMARY);
    ix.accounts
        .iter_mut()
        .find(|meta| meta.pubkey == own)
        .expect("close_pot must pass the caller's own Pot")
        .pubkey = pot;

    assert!(
        send(&mut svm, &stranger, &[ix]).is_err(),
        "a stranger must not be able to close another owner's Pot"
    );
    assert_eq!(
        svm.get_account(&pot).unwrap().lamports,
        funded,
        "the victim's rent must be untouched"
    );
}

/// The point of the salt: one owner, many Pots, each its own storage. Mirrors the EVM kitchen,
/// where `deployPot(owner, salt)` gives an owner as many Pots as they want.
///
/// Asserted by writing through one and reading both, rather than by the addresses differing — two
/// distinct addresses that happened to share storage would pass the weaker check.
#[test]
fn salts_give_one_authority_independent_pots() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let other = [7u8; 32];

    let first = salted_pot_pda(&owner, PRIMARY);
    let second = salted_pot_pda(&owner, other);
    assert_ne!(
        first, second,
        "a different salt must derive a different Pot"
    );

    send(
        &mut svm,
        &payer,
        &[salted_create_pot_ix(&owner, PRIMARY, 64)],
    )
    .unwrap();
    send(&mut svm, &payer, &[salted_create_pot_ix(&owner, other, 64)]).unwrap();

    stage_code(&mut svm, &payer, 90, SSTORE_PROGRAM);
    let mut cook = salted_cook_from_account_ix(&owner, 90, other, None);
    cook.accounts.push(AccountMeta::new(second, false));
    send(&mut svm, &payer, &[heap_frame(), cook]).unwrap();

    assert_eq!(
        &svm.get_account(&second).unwrap().data[..4],
        &[0xDE, 0xAD, 0xBE, 0xEF],
        "the cooked program must write the Pot its salt names"
    );
    assert_eq!(
        &svm.get_account(&first).unwrap().data[..4],
        &[0u8; 4],
        "and must leave the owner's other Pot untouched"
    );

    // Closing one leaves the other whole — they share an owner and nothing else.
    send(&mut svm, &payer, &[salted_close_pot_ix(&owner, other)]).unwrap();
    assert!(svm
        .get_account(&second)
        .is_none_or(|account| account.lamports == 0));
    assert!(svm.get_account(&first).unwrap().lamports > 0);
}

/// `cook` signs for the Pot its salt names and no other. An owner holding two Pots cannot reach
/// the second by attaching it to a cook that named the first — the signature the engine sees is
/// derived, not taken from the account list.
#[test]
fn cook_signs_only_the_pot_its_salt_names() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let other = [7u8; 32];

    send(
        &mut svm,
        &payer,
        &[salted_create_pot_ix(&owner, PRIMARY, 64)],
    )
    .unwrap();
    send(&mut svm, &payer, &[salted_create_pot_ix(&owner, other, 64)]).unwrap();

    stage_code(&mut svm, &payer, 91, SSTORE_PROGRAM);
    // Names PRIMARY, attaches the other one.
    let mut cook = salted_cook_from_account_ix(&owner, 91, PRIMARY, None);
    cook.accounts
        .push(AccountMeta::new(salted_pot_pda(&owner, other), false));

    let failure = send(&mut svm, &payer, &[heap_frame(), cook]).unwrap_err();
    assert!(
        format!("{:?}", failure.err).contains("MissingRequiredSignature"),
        "expected AccountNotSigner for the unnamed Pot, got {:?}",
        failure.err
    );
    assert_eq!(
        &svm.get_account(&salted_pot_pda(&owner, other))
            .unwrap()
            .data[..4],
        &[0u8; 4],
        "the unnamed Pot must be untouched"
    );
}

/// A salt that names no live Pot must fail, not report a rent reclaim that did not happen. This is
/// the mistake a human actually makes — every derivation is valid, `UncheckedAccount` checks no
/// existence, and every step of the close is a no-op on an empty address.
#[test]
fn close_pot_refuses_a_salt_that_names_no_pot() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    send(
        &mut svm,
        &payer,
        &[salted_create_pot_ix(&owner, PRIMARY, 64)],
    )
    .unwrap();
    let real = salted_pot_pda(&owner, PRIMARY);
    let funded = svm.get_account(&real).unwrap().lamports;

    let failure = send(&mut svm, &payer, &[salted_close_pot_ix(&owner, [9u8; 32])]).unwrap_err();

    assert!(
        failure_contains(&failure, "PotNotFound"),
        "expected the kitchen to name the missing Pot, got {:?}",
        failure.err
    );
    assert_eq!(
        svm.get_account(&real).unwrap().lamports,
        funded,
        "the owner's real Pot must be untouched"
    );
}

fn cook_ix(owner: &Pubkey, bytecode: &[u8]) -> Instruction {
    salted_cook_ix(owner, PRIMARY, bytecode)
}

/// A cook of `program` on either transport: inline, or from the code buffer staged under `nonce`,
/// which must hold `program`.
fn cook_on(owner: &Pubkey, staged: bool, nonce: u64, program: &[u8]) -> Instruction {
    if staged {
        cook_from_account_ix(owner, nonce, None)
    } else {
        cook_ix(owner, program)
    }
}

/// The inline transport. No code buffer, so no `pin` and no code account — the engine's account 0 is the
/// caller's first tail account, exactly as it is once `execute_from_account` has split the code off.
fn salted_cook_ix(owner: &Pubkey, pot_salt: [u8; 32], bytecode: &[u8]) -> Instruction {
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::Cook {
            owner: *owner,
            engine_program: ENGINE,
            pot: salted_pot_pda(owner, pot_salt),
            fee: fee_accounts(owner),
        }
        .to_account_metas(None),
        data: kitchen::instruction::Cook {
            pot_salt,
            pot_bump: salted_pot_bump(owner, pot_salt),
            bytecode: bytecode.to_vec(),
            max_execution_fee: 0,
        }
        .data(),
    }
}

/// The property that makes two transports one feature: the same program returns the same bytes
/// whichever route it took. Asserted non-empty as well as equal — two empty results would satisfy
/// equality while proving nothing ran.
#[test]
fn both_cook_transports_agree_on_the_same_program() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();

    stage_code(&mut svm, &payer, 60, PROGRAM);
    let staged = send(
        &mut svm,
        &payer,
        &[heap_frame(), cook_from_account_ix(&owner, 60, None)],
    )
    .unwrap()
    .return_data
    .data;

    let inline = send(&mut svm, &payer, &[heap_frame(), cook_ix(&owner, PROGRAM)])
        .unwrap()
        .return_data
        .data;

    assert!(!staged.is_empty(), "the staged cook returned nothing");
    assert_eq!(
        staged, inline,
        "the two transports disagree on the same program"
    );
}

/// An inline cook signs for the Pot the same way a staged one does, and its tail starts where a
/// staged cook's does. Both ride on this one assertion: `SSTORE_PROGRAM` writes account index 0, so
/// a code account wrongly prepended on this path would shift the Pot out from under it and the
/// write would land elsewhere — or nowhere.
#[test]
fn an_inline_cook_writes_its_authoritys_pot() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();
    let pot = pot_pda(&owner);

    send(&mut svm, &payer, &[create_pot_ix(&owner, 64)]).unwrap();

    let mut cook = cook_ix(&owner, SSTORE_PROGRAM);
    cook.accounts.push(AccountMeta::new(pot, false));
    send(&mut svm, &payer, &[heap_frame(), cook]).unwrap();

    assert_eq!(
        &svm.get_account(&pot).unwrap().data[..4],
        &[0xDE, 0xAD, 0xBE, 0xEF],
        "the inline program's write must persist in the Pot"
    );
}

/// The transports do not cross-talk. An owner with a finalized code buffer that inline-cooks
/// something else runs what it passed, not what it staged — the inline path reads no code buffer at all,
/// which is also why it needs no `pin`.
#[test]
fn an_inline_cook_ignores_a_staged_buffer() {
    let (mut svm, payer) = setup();
    let owner = payer.pubkey();

    // Staged: (3 + 7) * 5 = 50. Inline: a program returning a distinguishable constant.
    stage_code(&mut svm, &payer, 61, PROGRAM);
    let staged = send(
        &mut svm,
        &payer,
        &[heap_frame(), cook_from_account_ix(&owner, 61, None)],
    )
    .unwrap()
    .return_data
    .data;

    let inline = send(
        &mut svm,
        &payer,
        &[heap_frame(), cook_ix(&owner, &returns(99))],
    )
    .unwrap()
    .return_data
    .data;

    assert_ne!(
        staged, inline,
        "the inline cook returned the staged code_buffer's result"
    );
    assert_eq!(
        inline.last(),
        Some(&99u8),
        "the inline cook must return what it was handed"
    );
}

// ---------------------------------------------------------------------------------------------
// The Pot's bump: every cook passes it, and the kitchen checks it rather than searching for it.
// ---------------------------------------------------------------------------------------------

/// Owners whose `PRIMARY` Pot has each canonical bump from 255 down to 236, as `(bump, seed)`: the
/// owner is `Keypair::new_from_array` of `seed`'s little-endian bytes, zero-padded to 32. Ground
/// offline; a bump of 255 - k turns up once in about 2^(k+1) owners, so a random payer almost never
/// reaches the low end. `bump_owner` checks each entry against `find_program_address`, so a wrong
/// row fails by name instead of measuring the wrong owner.
const OWNERS_BY_BUMP: [(u8, u64); 20] = [
    (255, 5),
    (254, 0),
    (253, 4),
    (252, 2),
    (251, 34),
    (250, 37),
    (249, 19),
    (248, 459),
    (247, 238),
    (246, 644),
    (245, 422),
    (244, 875),
    (243, 7_454),
    (242, 2_731),
    (241, 32_635),
    (240, 20_264),
    (239, 164_962),
    (238, 15_939),
    (237, 463_318),
    (236, 284_586),
];

/// The funded owner whose `PRIMARY` Pot has canonical bump `bump`, from `OWNERS_BY_BUMP`.
fn bump_owner(svm: &mut LiteSVM, bump: u8) -> Keypair {
    let (_, seed) = OWNERS_BY_BUMP
        .iter()
        .find(|(candidate, _)| *candidate == bump)
        .expect("a bump the table covers");
    let mut secret = [0u8; 32];
    secret[..8].copy_from_slice(&seed.to_le_bytes());
    let owner = Keypair::new_from_array(secret);
    assert_eq!(
        salted_pot_bump(&owner.pubkey(), PRIMARY),
        bump,
        "OWNERS_BY_BUMP's seed {seed} does not give bump {bump}"
    );
    svm.airdrop(&owner.pubkey(), 10_000_000_000).unwrap();
    owner
}

/// `bump_owner`'s owner at bump 250 with their `PRIMARY` Pot created, `SSTORE_PROGRAM` staged under
/// nonce 0, and the Pot's address.
fn owner_with_pot(svm: &mut LiteSVM) -> (Keypair, Pubkey) {
    let owner = bump_owner(svm, 250);
    let pot = pot_pda(&owner.pubkey());
    send(svm, &owner, &[create_pot_ix(&owner.pubkey(), 64)]).unwrap();
    stage_code(svm, &owner, 0, SSTORE_PROGRAM);
    (owner, pot)
}

/// A cook costs the same whatever its Pot's bump. The kitchen used to search for the bump twice per
/// cook — once for the accounts constraint, once for the signer seeds — at one
/// `create_program_address` per attempt, so each step below 255 cost every cook of that Pot 3,000
/// CU more, forever. Now it checks the bump it is given, once. Measured on both transports across
/// 20 owners, one per bump from 255 to 236.
#[test]
fn a_cook_costs_the_same_whatever_its_pots_bump() {
    let (mut svm, _) = setup();
    let mut inline = Vec::new();
    let mut staged = Vec::new();

    for (bump, _) in OWNERS_BY_BUMP {
        let owner = bump_owner(&mut svm, bump);
        let result = send(
            &mut svm,
            &owner,
            &[heap_frame(), cook_ix(&owner.pubkey(), PROGRAM)],
        )
        .unwrap();
        assert_eq!(result.return_data.data, expected_word(50));
        inline.push((bump, result.compute_units_consumed));

        stage_code(&mut svm, &owner, 0, PROGRAM);
        let result = send(
            &mut svm,
            &owner,
            &[heap_frame(), cook_from_account_ix(&owner.pubkey(), 0, None)],
        )
        .unwrap();
        assert_eq!(result.return_data.data, expected_word(50));
        staged.push((bump, result.compute_units_consumed));
    }

    for (transport, costs) in [("inline", &inline), ("staged", &staged)] {
        assert!(
            costs
                .iter()
                .all(|(_, compute_units)| *compute_units == costs[0].1),
            "{transport} cooks must cost the same CU at every bump, got (bump, CU) {costs:?}"
        );
    }
}

/// A Pot exists only at its canonical bump — `create_pot` mints it there — and a cook that names it
/// with any other bump is refused before anything runs: Anchor derives the address from the bump it
/// was given, and it is not the Pot passed. Both failure shapes are covered: a higher bump, whose
/// seeds land on the curve and derive no address at all, and a lower one, which derives a
/// different address.
#[test]
fn a_wrong_bump_for_an_existing_pot_is_refused() {
    let (mut svm, _) = setup();
    let (owner, pot) = owner_with_pot(&mut svm);
    let lower = non_canonical_bump(&owner.pubkey());

    for wrong in [255, lower] {
        for staged in [false, true] {
            let mut cook = cook_on(&owner.pubkey(), staged, 0, SSTORE_PROGRAM);
            set_pot_bump(&mut cook, wrong);
            cook.accounts.push(AccountMeta::new(pot, false));

            let failure = send(&mut svm, &owner, &[heap_frame(), cook]).unwrap_err();
            assert!(
                failure_contains(&failure, "caused by account: pot")
                    && failure_contains(&failure, "ConstraintSeeds"),
                "bump {wrong} (staged: {staged}): expected ConstraintSeeds on the pot, logs: {:?}",
                failure.meta.logs
            );
        }
    }
    assert_eq!(
        &svm.get_account(&pot).unwrap().data[..4],
        &[0u8; 4],
        "the Pot must be untouched"
    );
}

/// The one shape the bump check lets through: a bump below the canonical one together with the
/// address IT derives. That address is not a Pot — `create_pot` never mints one there — so it acts as
/// an unused salt would: an empty Pot in the same owner's namespace, which no other owner or salt
/// derives, and a cook that keeps no storage runs there. It cannot reach the owner's real Pot: the
/// kitchen signs only the address the bump derives, so the real Pot attached to the same cook stays
/// unsigned and the engine refuses to write it. Both transports.
#[test]
fn a_non_canonical_bump_cannot_reach_the_pot() {
    let (mut svm, _) = setup();
    let (owner, pot) = owner_with_pot(&mut svm);
    stage_code(&mut svm, &owner, 1, PROGRAM);
    let lower = non_canonical_bump(&owner.pubkey());
    let other = Pubkey::create_program_address(
        &[POT_SEED, owner.pubkey().as_ref(), &PRIMARY, &[lower]],
        &kitchen::ID,
    )
    .unwrap();
    // The cook names `other` at `lower` in the Pot's place.
    let at_lower = |mut cook: Instruction| {
        set_pot_bump(&mut cook, lower);
        cook.accounts
            .iter_mut()
            .find(|meta| meta.pubkey == pot)
            .expect("cook passes the Pot")
            .pubkey = other;
        cook
    };

    for staged in [false, true] {
        let writes = cook_on(&owner.pubkey(), staged, 0, SSTORE_PROGRAM);
        let keeps_no_storage = cook_on(&owner.pubkey(), staged, 1, PROGRAM);

        let result = send(
            &mut svm,
            &owner,
            &[heap_frame(), at_lower(keeps_no_storage)],
        )
        .unwrap_or_else(|failure| {
            panic!(
                "staged: {staged}: a cook at {lower} with its own address must run, logs: {:?}",
                failure.meta.logs
            )
        });
        assert_eq!(result.return_data.data, expected_word(50));

        let mut cook = at_lower(writes);
        cook.accounts.push(AccountMeta::new(pot, false));
        let failure = send(&mut svm, &owner, &[heap_frame(), cook]).unwrap_err();
        assert!(
            format!("{:?}", failure.err).contains("MissingRequiredSignature"),
            "staged: {staged}: expected AccountNotSigner for the canonical Pot, got {:?}",
            failure.err
        );
        assert_eq!(
            &svm.get_account(&pot).unwrap().data[..4],
            &[0u8; 4],
            "staged: {staged}: the canonical Pot must be untouched"
        );
    }
}

/// The discriminator the 1.0.0 Kitchen gave `name`: Anchor's default, `sha256("global:<name>")[..8]`.
fn v1_discriminator(name: &str) -> [u8; 8] {
    sha256(format!("global:{name}").as_bytes())[..8]
        .try_into()
        .unwrap()
}

/// A client built for the 1.0.0 Kitchen is refused at dispatch, before Anchor reads an account or an
/// argument: the cooks' discriminators changed with their arguments, so a 1.0.0 cook starts with
/// bytes no instruction answers to and fails `InstructionFallbackNotFound` (101). Anchor dispatches on
/// the leading bytes alone, so what holds for these payloads holds for every 1.0.0 cook: each starts
/// with one of the two 1.0.0 discriminators, sent here bare as well. Both transports, at the live fee and
/// above it, pinned and not; the engine never runs, no fee moves and the Pot keeps its bytes.
///
/// The discriminator is what refuses them, not the arguments failing to decode. One payload here is
/// a valid 1.0.0 cook that decodes cleanly as 1.1.0 arguments naming this Pot at its canonical bump: its
/// program is 506 bytes, 0x1FA, so the length's low byte reads as the bump, and starts with a zero
/// byte, which completes a program length of 1. Borsh reads field by field and leaves the rest of
/// the data unread, so had the cooks kept their 1.0.0 discriminators, that cook would have run a
/// one-byte program the client never sent, under a fee cap taken from its program's bytes.
#[test]
fn a_1_0_0_cook_matches_no_instruction() {
    let (mut svm, _) = setup_with_initial_fee();
    let (owner, pot) = owner_with_pot(&mut svm);
    let fee = svm
        .get_account(&fee_config_pda())
        .map(|account| {
            kitchen::ExecutionFeeConfig::try_deserialize(&mut account.data.as_slice())
                .unwrap()
                .execution_fee
        })
        .unwrap();
    assert!(fee > 0, "the live fee must be one a 1.0.0 cook could pay");

    let cook = v1_discriminator("cook");
    let cook_from_account = v1_discriminator("cook_from_account");
    // 1.0.0 `cook(pot_salt, bytecode, max_execution_fee)`.
    let inline = |program: &[u8], cap: u64| {
        [
            cook.as_slice(),
            &PRIMARY,
            &(program.len() as u32).to_le_bytes(),
            program,
            &cap.to_le_bytes(),
        ]
        .concat()
    };
    // 1.0.0 `cook_from_account(pot_salt, pin, max_execution_fee)`.
    let staged = |pin: Option<[u8; 32]>, cap: u64| {
        let pin = pin.map_or(vec![0], |pin| [[1].as_slice(), &pin].concat());
        [
            cook_from_account.as_slice(),
            &PRIMARY,
            &pin,
            &cap.to_le_bytes(),
        ]
        .concat()
    };

    let mut stop_led = vec![0u8; 0x1FA];
    stop_led[2..10].copy_from_slice(&u64::MAX.to_le_bytes());
    let decodes = inline(&stop_led, fee);
    let as_v2 = kitchen::instruction::Cook::deserialize(&mut &decodes[8..])
        .expect("the STOP-led 1.0.0 cook decodes as 1.1.0 arguments");
    assert_eq!(
        (
            as_v2.pot_bump,
            as_v2.bytecode.as_slice(),
            as_v2.max_execution_fee
        ),
        (250, [0].as_slice(), u64::MAX),
        "read as 1.1.0, the STOP-led 1.0.0 cook names the canonical bump and a one-byte program"
    );

    for (shape, data, is_staged) in [
        ("inline", inline(SSTORE_PROGRAM, fee), false),
        ("inline, uncapped", inline(SSTORE_PROGRAM, u64::MAX), false),
        ("inline, decodes as 1.1.0", decodes, false),
        ("inline, discriminator only", cook.to_vec(), false),
        ("staged, no pin", staged(None, fee), true),
        (
            "staged, pinned",
            staged(Some(sha256(SSTORE_PROGRAM)), fee),
            true,
        ),
        (
            "staged, mispinned, uncapped",
            staged(Some([0xff; 32]), u64::MAX),
            true,
        ),
        (
            "staged, discriminator only",
            cook_from_account.to_vec(),
            true,
        ),
    ] {
        let mut ix = cook_on(&owner.pubkey(), is_staged, 0, SSTORE_PROGRAM);
        ix.data = data;
        // Where a 1.0.0 cook of `SSTORE_PROGRAM` writes: the tail's first account.
        ix.accounts.push(AccountMeta::new(pot, false));
        let treasury = svm.get_account(&fee_config_pda()).unwrap().lamports;

        let failure = send(&mut svm, &owner, &[heap_frame(), ix]).unwrap_err();
        assert!(
            format!("{:?}", failure.err).contains("InstructionError(1, Custom(101))")
                && failure_contains(&failure, "InstructionFallbackNotFound")
                && !failure_contains(&failure, &format!("Program {ENGINE} invoke")),
            "{shape}: expected InstructionFallbackNotFound before the engine, got {:?}, logs: {:?}",
            failure.err,
            failure.meta.logs
        );
        assert_eq!(
            svm.get_account(&fee_config_pda()).unwrap().lamports,
            treasury,
            "{shape}: no fee may move"
        );
        assert_eq!(
            &svm.get_account(&pot).unwrap().data[..4],
            &[0u8; 4],
            "{shape}: the Pot must be untouched"
        );
    }
}

/// A cook through the Kitchen forwards the Pot as a signer and returns the program's result.
#[test]
fn a_cook_through_the_kitchen_runs_the_same_program() {
    let (mut svm, payer) = setup();
    let cooked = send(
        &mut svm,
        &payer,
        &[
            heap_frame(),
            salted_cook_ix(&payer.pubkey(), PRIMARY, PROGRAM),
        ],
    )
    .expect("a cook through the kitchen reaches the engine with its Pot signed")
    .return_data
    .data;
    assert_eq!(cooked, expected_word(50));
}

/// The highest bump below `owner`'s canonical one that still derives an address.
fn non_canonical_bump(owner: &Pubkey) -> u8 {
    (0..salted_pot_bump(owner, PRIMARY))
        .rev()
        .find(|bump| {
            Pubkey::create_program_address(
                &[POT_SEED, owner.as_ref(), &PRIMARY, &[*bump]],
                &kitchen::ID,
            )
            .is_ok()
        })
        .expect("some lower bump derives an address")
}

/// Rewrites a cook's `pot_bump`, the byte right after the discriminator and the 32-byte salt on both
/// transports.
fn set_pot_bump(cook: &mut Instruction, bump: u8) {
    cook.data[8 + 32] = bump;
}

/// A program that answers the 32-byte word `value`.
fn returns(value: u64) -> Vec<u8> {
    [vec![stub_engine::RETURN], expected_word(value)].concat()
}
