//! Fee behavior exercised against the Kitchen SBF binary and the stand-in engine.
use super::*;

const FEE: u64 = 25_000;
/// What a withdrawal destination starts with. The runtime refuses a transaction that leaves a
/// credited account rent-paying, so a treasury has to be rent-exempt before it can take a fee.
const TREASURY: u64 = 1_000_000_000;

solana_program_runtime::declare_process_instruction!(FeeFreeEngine, 1, |_invoke_context| {
    Ok(())
});

fn config(svm: &LiteSVM) -> kitchen::ExecutionFeeConfig {
    let account = svm.get_account(&fee_config_pda()).unwrap();
    kitchen::ExecutionFeeConfig::try_deserialize(&mut account.data.as_slice()).unwrap()
}

/// The fee an integrator would read before cooking: the canonical config PDA, fetched and
/// deserialized. There is no getter instruction — an account read needs no transaction, no
/// blockhash and no fee payer, and the account is in the IDL like any other.
fn quote(svm: &LiteSVM) -> u64 {
    config(svm).execution_fee
}

#[test]
fn zero_initial_fee_is_rejected_without_creating_configuration() {
    let (mut svm, payer) = setup_without_fee_config();
    let mut ix = initialize_fee_ix(&payer.pubkey());
    ix.data = kitchen::instruction::InitializeExecutionFee { initial_fee: 0 }.data();
    let err = send(&mut svm, &payer, &[ix]).unwrap_err();
    assert!(failure_contains(&err, "ZeroInitialExecutionFee"), "{err:?}");
    assert!(svm.get_account(&fee_config_pda()).is_none());
    // Rejection must not consume initialization: retry with a positive full-width value.
    let mut ix = initialize_fee_ix(&payer.pubkey());
    ix.data = kitchen::instruction::InitializeExecutionFee {
        initial_fee: u64::MAX,
    }
    .data();
    send(&mut svm, &payer, &[ix]).unwrap();
    assert_eq!(quote(&svm), u64::MAX);
}

#[test]
fn quoted_fee_funds_both_transports_and_a_stale_quote_fails_closed() {
    for staged in [false, true] {
        let (mut svm, payer) = priced_setup(PROGRAM);
        let quoted = quote(&svm);
        let before = balance(&svm, fee_config_pda());
        send(&mut svm, &payer, &[set_fee_ix(&payer.pubkey(), quoted + 1)]).unwrap();
        let err = send(
            &mut svm,
            &payer,
            &[
                heap_frame(),
                cook_with_fee(payer.pubkey(), staged, PROGRAM, quoted),
            ],
        )
        .unwrap_err();
        assert!(
            failure_contains(&err, "ExecutionFeeExceedsMaximum"),
            "{err:?}"
        );
        assert_eq!(balance(&svm, fee_config_pda()), before);
        let current = quote(&svm);
        assert_eq!(current, quoted + 1);
        let result = send(
            &mut svm,
            &payer,
            &[
                heap_frame(),
                cook_with_fee(payer.pubkey(), staged, PROGRAM, current),
            ],
        )
        .unwrap();
        assert_eq!(result.return_data.data, expected_word(50));
        assert_eq!(balance(&svm, fee_config_pda()) - before, current);
    }
}

fn balance(svm: &LiteSVM, key: Pubkey) -> u64 {
    svm.get_account(&key).map_or(0, |account| account.lamports)
}

fn cook_with_fee(owner: Pubkey, staged: bool, program: &[u8], maximum: u64) -> Instruction {
    let mut ix = cook_on(&owner, staged, 150, program);
    // Both transports append the signed u64 cap after their existing arguments.
    let cap = ix.data.len() - 8;
    ix.data[cap..].copy_from_slice(&maximum.to_le_bytes());
    ix
}

fn priced_setup(program: &[u8]) -> (LiteSVM, Keypair) {
    let (mut svm, payer) = setup_with_initial_fee();
    stage_code(&mut svm, &payer, 150, program);
    (svm, payer)
}

#[test]
fn fee_initialization_starts_positive_and_cannot_be_reinitialized() {
    let (mut svm, payer) = setup_with_initial_fee();
    assert_eq!(config(&svm).execution_fee, FEE);
    svm.expire_blockhash();
    assert!(send(&mut svm, &payer, &[initialize_fee_ix(&payer.pubkey())]).is_err());
    assert_eq!(config(&svm).execution_fee, FEE);
}

#[test]
fn fee_initialization_tolerates_dust_prefunding() {
    let (mut svm, payer) = setup_without_fee_config();
    svm.airdrop(&fee_config_pda(), 1_000_000).unwrap();
    send(&mut svm, &payer, &[initialize_fee_ix(&payer.pubkey())]).unwrap();
    assert_eq!(config(&svm).execution_fee, FEE);
    assert!(balance(&svm, fee_config_pda()) >= 1_000_000);
}

#[test]
fn fee_initialization_rejects_strangers_and_foreign_program_data() {
    let (mut svm, authority) = setup_without_fee_config();
    let stranger = Keypair::new();
    svm.airdrop(&stranger.pubkey(), 100_000_000).unwrap();
    let err = send(
        &mut svm,
        &stranger,
        &[initialize_fee_ix(&stranger.pubkey())],
    )
    .unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");
    assert!(svm.get_account(&fee_config_pda()).is_none());

    set_upgrade_authority(&mut svm, FOREIGN_PROGRAM, Some(stranger.pubkey()));
    let mut forged = initialize_fee_ix(&stranger.pubkey());
    forged
        .accounts
        .iter_mut()
        .find(|meta| meta.pubkey == program_data_pda(&kitchen::ID))
        .unwrap()
        .pubkey = program_data_pda(&FOREIGN_PROGRAM);
    let err = send(&mut svm, &stranger, &[forged]).unwrap_err();
    assert!(failure_contains(&err, "InvalidProgramData"), "{err:?}");
    assert!(svm.get_account(&fee_config_pda()).is_none());
    send(
        &mut svm,
        &authority,
        &[initialize_fee_ix(&authority.pubkey())],
    )
    .unwrap();
}

#[test]
fn fee_updates_follow_the_live_upgrade_authority_and_support_full_u64() {
    let (mut svm, authority) = setup();
    let next = Keypair::new();
    svm.airdrop(&next.pubkey(), 100_000_000).unwrap();
    let err = send(&mut svm, &next, &[set_fee_ix(&next.pubkey(), 1)]).unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");
    assert_eq!(config(&svm).execution_fee, 0);
    set_upgrade_authority(&mut svm, kitchen::ID, Some(next.pubkey()));
    let err = send(&mut svm, &authority, &[set_fee_ix(&authority.pubkey(), 2)]).unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");
    send(&mut svm, &next, &[set_fee_ix(&next.pubkey(), u64::MAX)]).unwrap();
    assert_eq!(config(&svm).execution_fee, u64::MAX);
    send(&mut svm, &next, &[set_fee_ix(&next.pubkey(), 0)]).unwrap();
    assert_eq!(config(&svm).execution_fee, 0);
    set_upgrade_authority(&mut svm, kitchen::ID, None);
    let err = send(&mut svm, &next, &[set_fee_ix(&next.pubkey(), 3)]).unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");
}

#[test]
fn fee_admin_requires_a_signature_and_rejects_a_foreign_program() {
    let (mut svm, authority) = setup();
    let stranger = Keypair::new();
    svm.airdrop(&stranger.pubkey(), 100_000_000).unwrap();
    let mut unsigned = set_fee_ix(&authority.pubkey(), FEE);
    unsigned
        .accounts
        .iter_mut()
        .for_each(|meta| meta.is_signer = false);
    let err = send(&mut svm, &stranger, &[unsigned]).unwrap_err();
    assert!(failure_contains(&err, "AccountNotSigner"), "{err:?}");
    let mut foreign = set_fee_ix(&stranger.pubkey(), FEE);
    set_upgrade_authority(&mut svm, FOREIGN_PROGRAM, Some(stranger.pubkey()));
    foreign
        .accounts
        .iter_mut()
        .find(|meta| meta.pubkey == kitchen::ID)
        .unwrap()
        .pubkey = FOREIGN_PROGRAM;
    foreign
        .accounts
        .iter_mut()
        .find(|meta| meta.pubkey == program_data_pda(&kitchen::ID))
        .unwrap()
        .pubkey = program_data_pda(&FOREIGN_PROGRAM);
    assert!(send(&mut svm, &stranger, &[foreign]).is_err());
    assert_eq!(config(&svm).execution_fee, 0);
}

#[test]
fn both_transports_collect_exactly_one_fee_for_any_engine_and_preserve_output() {
    for staged in [false, true] {
        let (mut svm, payer) = priced_setup(PROGRAM);
        for engine in [ENGINE, OTHER_ENGINE] {
            let before = balance(&svm, fee_config_pda());
            let payer_before = balance(&svm, payer.pubkey());
            let mut ix = cook_with_fee(payer.pubkey(), staged, PROGRAM, FEE + 123);
            ix.accounts
                .iter_mut()
                .find(|meta| meta.pubkey == ENGINE)
                .unwrap()
                .pubkey = engine;
            let result = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap();
            assert_eq!(result.return_data.data, expected_word(50));
            assert_eq!(balance(&svm, fee_config_pda()) - before, FEE);
            // One transaction signature costs 5,000 lamports in this harness; the surplus cap
            // is not a transfer and cannot consume the payer's remaining SOL.
            assert_eq!(payer_before - balance(&svm, payer.pubkey()), FEE + 5_000);
            println!(
                "fee execution: staged={staged} engine={engine} cu={}",
                result.compute_units_consumed
            );
        }
    }
}

#[test]
fn a_replacement_engine_with_no_fee_logic_still_pays_the_kitchen() {
    for staged in [false, true] {
        let (mut svm, payer) = priced_setup(PROGRAM);
        let fee_free_engine = Pubkey::new_unique();
        svm.add_builtin(fee_free_engine, FeeFreeEngine::vm);
        let mut ix = cook_with_fee(payer.pubkey(), staged, PROGRAM, FEE);
        ix.accounts
            .iter_mut()
            .find(|meta| meta.pubkey == ENGINE)
            .unwrap()
            .pubkey = fee_free_engine;
        let before = balance(&svm, fee_config_pda());
        send(&mut svm, &payer, &[heap_frame(), ix]).unwrap();
        assert_eq!(balance(&svm, fee_config_pda()) - before, FEE);
    }
}

#[test]
fn both_transports_accept_zero_fee_without_transferring_lamports() {
    for staged in [false, true] {
        let (mut svm, payer) = setup();
        stage_code(&mut svm, &payer, 150, PROGRAM);
        let before = balance(&svm, fee_config_pda());
        let result = send(
            &mut svm,
            &payer,
            &[
                heap_frame(),
                cook_with_fee(payer.pubkey(), staged, PROGRAM, 0),
            ],
        )
        .unwrap();
        assert_eq!(result.return_data.data, expected_word(50));
        assert_eq!(balance(&svm, fee_config_pda()), before);
        assert!(!result
            .logs
            .iter()
            .any(|line| line.contains("Program 11111111111111111111111111111111 invoke")));
        send(&mut svm, &payer, &[set_fee_ix(&payer.pubkey(), FEE)]).unwrap();
        let paid = send(
            &mut svm,
            &payer,
            &[
                heap_frame(),
                cook_with_fee(payer.pubkey(), staged, PROGRAM, FEE),
            ],
        )
        .unwrap();
        assert_eq!(balance(&svm, fee_config_pda()) - before, FEE);
        assert_eq!(paid.return_data.data, result.return_data.data);
        println!(
            "paired fee execution: staged={staged} zero_cu={} paid_cu={} transfer_overhead_cu={}",
            result.compute_units_consumed,
            paid.compute_units_consumed,
            paid.compute_units_consumed - result.compute_units_consumed
        );
    }
}

#[test]
fn both_transports_reject_fee_increases_above_the_signed_cap_before_execution() {
    for staged in [false, true] {
        let (mut svm, payer) = priced_setup(SSTORE_PROGRAM);
        send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 64)]).unwrap();
        let before = balance(&svm, fee_config_pda());
        let mut ix = cook_with_fee(payer.pubkey(), staged, SSTORE_PROGRAM, FEE - 1);
        ix.accounts.push(AccountMeta::new(
            salted_pot_pda(&payer.pubkey(), PRIMARY),
            false,
        ));
        let err = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap_err();
        assert!(
            failure_contains(&err, "ExecutionFeeExceedsMaximum"),
            "{err:?}"
        );
        assert!(!err
            .meta
            .logs
            .iter()
            .any(|line| line.contains(&format!("Program {ENGINE} invoke"))));
        assert_eq!(balance(&svm, fee_config_pda()), before);
        assert!(svm
            .get_account(&salted_pot_pda(&payer.pubkey(), PRIMARY))
            .unwrap()
            .data
            .iter()
            .all(|byte| *byte == 0));
    }
}

#[test]
fn both_transports_reject_insufficient_payment_before_the_engine() {
    for staged in [false, true] {
        let (mut svm, payer) = priced_setup(PROGRAM);
        send(&mut svm, &payer, &[set_fee_ix(&payer.pubkey(), u64::MAX)]).unwrap();
        let before = balance(&svm, fee_config_pda());
        let err = send(
            &mut svm,
            &payer,
            &[
                heap_frame(),
                cook_with_fee(payer.pubkey(), staged, PROGRAM, u64::MAX),
            ],
        )
        .unwrap_err();
        assert!(failure_contains(&err, "ExecutionFeeNotPaid"), "{err:?}");
        assert!(!err
            .meta
            .logs
            .iter()
            .any(|line| line.contains(&format!("Program {ENGINE} invoke"))));
        assert_eq!(balance(&svm, fee_config_pda()), before);
    }
}

#[test]
fn both_transports_roll_back_payment_and_storage_if_the_engine_reverts() {
    let program = [SSTORE_PROGRAM, REVERT_PROGRAM].concat();
    for staged in [false, true] {
        let (mut svm, payer) = priced_setup(&program);
        send(&mut svm, &payer, &[create_pot_ix(&payer.pubkey(), 64)]).unwrap();
        let pot = salted_pot_pda(&payer.pubkey(), PRIMARY);
        let before = balance(&svm, fee_config_pda());
        let payer_before = balance(&svm, payer.pubkey());
        let pot_before = svm.get_account(&pot).unwrap();
        let mut ix = cook_with_fee(payer.pubkey(), staged, &program, FEE);
        ix.accounts.push(AccountMeta::new(pot, false));
        let err = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap_err();
        assert_eq!(err.meta.return_data.data, vec![0xAA, 0xBB, 0xCC]);
        assert!(err
            .meta
            .logs
            .iter()
            .any(|line| line.contains("Program 11111111111111111111111111111111 success")));
        assert_eq!(balance(&svm, fee_config_pda()), before);
        assert_eq!(payer_before - balance(&svm, payer.pubkey()), 5_000);
        assert_eq!(svm.get_account(&pot).unwrap(), pot_before);
    }
}

#[test]
fn both_transports_require_the_canonical_initialized_writable_fee_account() {
    for staged in [false, true] {
        for attack in ["missing", "substitute", "readonly", "truncated-cap"] {
            let (mut svm, payer) = priced_setup(PROGRAM);
            let mut ix = cook_with_fee(payer.pubkey(), staged, PROGRAM, FEE);
            let before = balance(&svm, fee_config_pda());
            match attack {
                "missing" => {
                    // A canonical but absent account must fail even though an omitted config
                    // might otherwise be interpreted as the zero-fee default.
                    let account = solana_account::Account {
                        lamports: 0,
                        data: vec![],
                        owner: anchor_lang::system_program::ID,
                        executable: false,
                        rent_epoch: 0,
                    };
                    svm.set_account(fee_config_pda(), account).unwrap();
                }
                "substitute" => {
                    let fake = Pubkey::new_unique();
                    let mut account = svm.get_account(&fee_config_pda()).unwrap();
                    kitchen::ExecutionFeeConfig { execution_fee: 0 }
                        .try_serialize(&mut account.data.as_mut_slice())
                        .unwrap();
                    svm.set_account(fake, account).unwrap();
                    ix.accounts
                        .iter_mut()
                        .find(|meta| meta.pubkey == fee_config_pda())
                        .unwrap()
                        .pubkey = fake;
                }
                "readonly" => {
                    ix.accounts
                        .iter_mut()
                        .find(|meta| meta.pubkey == fee_config_pda())
                        .unwrap()
                        .is_writable = false
                }
                "truncated-cap" => {
                    ix.data.pop();
                }
                _ => unreachable!(),
            }
            let err = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap_err();
            assert!(
                !err.meta
                    .logs
                    .iter()
                    .any(|line| line.contains(&format!("Program {ENGINE} invoke"))),
                "{attack}: {err:?}"
            );
            if attack != "missing" {
                assert_eq!(balance(&svm, fee_config_pda()), before);
            }
        }
    }
}

#[test]
fn fee_payer_can_sponsor_both_transports_without_changing_msg_sender() {
    for staged in [false, true] {
        let (mut svm, owner) = priced_setup(MSG_SENDER_PROGRAM);
        let sponsor = Keypair::new();
        svm.airdrop(&sponsor.pubkey(), 1_000_000_000).unwrap();
        let mut ix = cook_with_fee(owner.pubkey(), staged, MSG_SENDER_PROGRAM, FEE);
        // The common fee accounts end with payer and system_program, separate from owner.
        let payer_index = ix.accounts.len() - 2;
        ix.accounts[payer_index].pubkey = sponsor.pubkey();
        ix.accounts
            .push(AccountMeta::new_readonly(owner.pubkey(), true));
        let owner_before = balance(&svm, owner.pubkey());
        let sponsor_before = balance(&svm, sponsor.pubkey());
        let tx = Transaction::new_signed_with_payer(
            &[heap_frame(), ix],
            Some(&sponsor.pubkey()),
            &[&sponsor, &owner],
            svm.latest_blockhash(),
        );
        let result = svm.send_transaction(tx).unwrap();
        assert_eq!(result.return_data.data, owner.pubkey().to_bytes());
        assert_eq!(balance(&svm, owner.pubkey()), owner_before);
        assert_eq!(
            sponsor_before - balance(&svm, sponsor.pubkey()),
            FEE + 10_000
        );
    }
}

#[test]
fn fee_payer_must_sign_and_cannot_alias_the_treasury() {
    let (mut svm, owner) = priced_setup(PROGRAM);
    let sponsor = Keypair::new();
    svm.airdrop(&sponsor.pubkey(), 1_000_000).unwrap();
    for alias in [false, true] {
        let mut ix = cook_with_fee(owner.pubkey(), false, PROGRAM, FEE);
        let payer_index = ix.accounts.len() - 2;
        ix.accounts[payer_index] = AccountMeta::new(
            if alias {
                fee_config_pda()
            } else {
                sponsor.pubkey()
            },
            false,
        );
        let before = balance(&svm, fee_config_pda());
        let err = send(&mut svm, &owner, &[heap_frame(), ix]).unwrap_err();
        assert!(failure_contains(&err, "AccountNotSigner"), "{err:?}");
        assert_eq!(balance(&svm, fee_config_pda()), before);
    }
}

#[test]
fn two_cooks_pay_twice() {
    let (mut svm, payer) = priced_setup(PROGRAM);
    let before = balance(&svm, fee_config_pda());
    let ix = cook_with_fee(payer.pubkey(), false, PROGRAM, FEE);
    send(&mut svm, &payer, &[heap_frame(), ix.clone(), ix]).unwrap();
    assert_eq!(balance(&svm, fee_config_pda()) - before, FEE * 2);
}

#[test]
fn staging_and_hash_mismatch_do_not_collect_execution_fees() {
    let (mut svm, payer) = priced_setup(PROGRAM);
    let before = balance(&svm, fee_config_pda());
    stage_code(&mut svm, &payer, 151, PROGRAM);
    assert_eq!(balance(&svm, fee_config_pda()), before);
    let mut ix = cook_with_fee(payer.pubkey(), true, PROGRAM, FEE);
    ix.data = kitchen::instruction::CookFromAccount {
        pot_salt: PRIMARY,
        pot_bump: salted_pot_bump(&payer.pubkey(), PRIMARY),
        pin: Some([0xff; 32]),
        max_execution_fee: FEE,
    }
    .data();
    let err = send(&mut svm, &payer, &[heap_frame(), ix]).unwrap_err();
    assert!(failure_contains(&err, "CodeBufferHashMismatch"), "{err:?}");
    assert_eq!(balance(&svm, fee_config_pda()), before);
}

#[test]
fn a_sweep_stops_at_the_rent_floor_and_the_next_cook_still_reads_the_config() {
    let (mut svm, authority) = priced_setup(PROGRAM);
    let floor = balance(&svm, fee_config_pda());
    for staged in [false, true] {
        send(
            &mut svm,
            &authority,
            &[
                heap_frame(),
                cook_with_fee(authority.pubkey(), staged, PROGRAM, FEE),
            ],
        )
        .unwrap();
    }
    assert_eq!(balance(&svm, fee_config_pda()), floor + 2 * FEE);

    let collected = treasury(&mut svm);
    send(
        &mut svm,
        &authority,
        &[withdraw_ix(&authority.pubkey(), &collected, None)],
    )
    .unwrap();
    assert_eq!(balance(&svm, collected) - TREASURY, 2 * FEE);
    assert_eq!(balance(&svm, fee_config_pda()), floor);

    // Swept dry, the account is still the canonical config every cook reads — zero its lamports
    // instead and the runtime reaps it, and the next cook fails on a missing account.
    let empty = treasury(&mut svm);
    send(
        &mut svm,
        &authority,
        &[withdraw_ix(&authority.pubkey(), &empty, None)],
    )
    .unwrap();
    assert_eq!(balance(&svm, empty), TREASURY, "nothing is above the floor");
    assert_eq!(quote(&svm), FEE);
    let result = send(
        &mut svm,
        &authority,
        &[
            heap_frame(),
            cook_with_fee(authority.pubkey(), false, PROGRAM, FEE + 1),
        ],
    )
    .unwrap();
    assert_eq!(result.return_data.data, expected_word(50));
    assert_eq!(balance(&svm, fee_config_pda()), floor + FEE);
}

#[test]
fn a_withdrawal_is_capped_by_what_sits_above_the_floor() {
    let (mut svm, authority) = priced_setup(PROGRAM);
    let floor = balance(&svm, fee_config_pda());
    send(
        &mut svm,
        &authority,
        &[
            heap_frame(),
            cook_with_fee(authority.pubkey(), false, PROGRAM, FEE),
        ],
    )
    .unwrap();
    let collected = treasury(&mut svm);

    // The floor is part of the balance but not part of the fees, so asking for a lamport more than
    // was collected is refused even though the account holds it.
    let err = send(
        &mut svm,
        &authority,
        &[withdraw_ix(&authority.pubkey(), &collected, Some(FEE + 1))],
    )
    .unwrap_err();
    assert!(failure_contains(&err, "InsufficientFeeBalance"), "{err:?}");
    assert_eq!(balance(&svm, fee_config_pda()), floor + FEE);

    send(
        &mut svm,
        &authority,
        &[withdraw_ix(&authority.pubkey(), &collected, Some(FEE / 2))],
    )
    .unwrap();
    assert_eq!(balance(&svm, collected) - TREASURY, FEE / 2);
    assert_eq!(balance(&svm, fee_config_pda()), floor + FEE - FEE / 2);

    // The destination has to be able to hold what it is sent: the runtime refuses a transaction
    // that leaves a credited account rent-paying, so collecting into a fresh empty address fails
    // and collects nothing.
    let err = send(
        &mut svm,
        &authority,
        &[withdraw_ix(
            &authority.pubkey(),
            &Pubkey::new_unique(),
            Some(FEE / 4),
        )],
    )
    .unwrap_err();
    assert!(
        format!("{:?}", err.err).contains("InsufficientFundsForRent"),
        "{err:?}"
    );
    assert_eq!(balance(&svm, fee_config_pda()), floor + FEE - FEE / 2);
}

#[test]
fn withdrawals_follow_the_live_upgrade_authority() {
    let (mut svm, authority) = priced_setup(PROGRAM);
    send(
        &mut svm,
        &authority,
        &[
            heap_frame(),
            cook_with_fee(authority.pubkey(), false, PROGRAM, FEE),
        ],
    )
    .unwrap();
    let before = balance(&svm, fee_config_pda());
    let stranger = Keypair::new();
    svm.airdrop(&stranger.pubkey(), 100_000_000).unwrap();

    let err = send(
        &mut svm,
        &stranger,
        &[withdraw_ix(&stranger.pubkey(), &stranger.pubkey(), None)],
    )
    .unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");

    set_upgrade_authority(&mut svm, FOREIGN_PROGRAM, Some(stranger.pubkey()));
    let mut forged = withdraw_ix(&stranger.pubkey(), &stranger.pubkey(), None);
    forged
        .accounts
        .iter_mut()
        .find(|meta| meta.pubkey == program_data_pda(&kitchen::ID))
        .unwrap()
        .pubkey = program_data_pda(&FOREIGN_PROGRAM);
    let err = send(&mut svm, &stranger, &[forged]).unwrap_err();
    assert!(failure_contains(&err, "InvalidProgramData"), "{err:?}");
    assert_eq!(balance(&svm, fee_config_pda()), before);

    set_upgrade_authority(&mut svm, kitchen::ID, Some(stranger.pubkey()));
    let err = send(
        &mut svm,
        &authority,
        &[withdraw_ix(&authority.pubkey(), &stranger.pubkey(), None)],
    )
    .unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");
    let collected = treasury(&mut svm);
    send(
        &mut svm,
        &stranger,
        &[withdraw_ix(&stranger.pubkey(), &collected, None)],
    )
    .unwrap();
    assert_eq!(balance(&svm, collected) - TREASURY, FEE);

    // An immutable Kitchen has an immutable fee and no way to collect one — the same statement.
    set_upgrade_authority(&mut svm, kitchen::ID, None);
    let unreachable = treasury(&mut svm);
    let err = send(
        &mut svm,
        &stranger,
        &[withdraw_ix(&stranger.pubkey(), &unreachable, None)],
    )
    .unwrap_err();
    assert!(failure_contains(&err, "NotFeeAuthority"), "{err:?}");
}

fn treasury(svm: &mut LiteSVM) -> Pubkey {
    let key = Pubkey::new_unique();
    svm.airdrop(&key, TREASURY).unwrap();
    key
}

fn withdraw_ix(authority: &Pubkey, recipient: &Pubkey, amount: Option<u64>) -> Instruction {
    Instruction {
        program_id: kitchen::ID,
        accounts: kitchen::accounts::WithdrawExecutionFees {
            authority: *authority,
            kitchen_program: kitchen::ID,
            program_data: program_data_pda(&kitchen::ID),
            fee_config: fee_config_pda(),
            recipient: *recipient,
        }
        .to_account_metas(None),
        data: kitchen::instruction::WithdrawExecutionFees { amount }.data(),
    }
}
