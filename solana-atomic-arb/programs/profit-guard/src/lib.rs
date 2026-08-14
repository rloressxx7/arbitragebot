//! Profit-guard: a 1-instruction program that asserts a minimum balance.
//!
//! Put this instruction LAST (before an optional Jito tip) in the atomic arb
//! transaction. If the wallet's lamports — or an SPL token account's amount —
//! is below `min`, the instruction fails and Solana reverts the entire
//! transaction: the buy, the sell, the wraps. The only money you can lose is
//! the priority fee / failed-tx fee, never the principal.
//!
//! Instruction data (9 bytes):
//!   [0]     mode   0 = check account.lamports(), 1 = check SPL token amount
//!   [1..9]  min    u64 little-endian
//!
//! Accounts:
//!   [0]  the account to inspect (wallet or token ATA). Read-only.

use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint,
    entrypoint::ProgramResult,
    msg,
    program_error::ProgramError,
    pubkey::Pubkey,
};

entrypoint!(process_instruction);

pub fn process_instruction(
    _program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if data.len() < 9 {
        msg!("profit-guard: data must be 9 bytes (mode + u64le min)");
        return Err(ProgramError::InvalidInstructionData);
    }
    let mode = data[0];
    let min = u64::from_le_bytes(data[1..9].try_into().unwrap());

    let iter = &mut accounts.iter();
    let target = next_account_info(iter)?;

    let actual: u64 = match mode {
        0 => target.lamports(),
        1 => {
            let d = target.try_borrow_data()?;
            // SPL / Token-2022 account: amount is u64 LE at offset 64.
            if d.len() < 72 {
                msg!("profit-guard: not a token account");
                return Err(ProgramError::InvalidAccountData);
            }
            let mut buf = [0u8; 8];
            buf.copy_from_slice(&d[64..72]);
            u64::from_le_bytes(buf)
        }
        _ => {
            msg!("profit-guard: mode must be 0 (lamports) or 1 (token)");
            return Err(ProgramError::InvalidInstructionData);
        }
    };

    if actual < min {
        msg!(
            "profit-guard: REVERT actual={} < min={} — arb not profitable",
            actual,
            min
        );
        return Err(ProgramError::InsufficientFunds);
    }

    msg!("profit-guard: ok actual={} min={}", actual, min);
    Ok(())
}
