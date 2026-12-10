//// Test fixtures for the MANDATE validators. Test data only: the keys and
//// signatures below come from a fixed, public test seed.

use aiken/crypto.{blake2b_224}
use aiken/interval
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use mandate/types.{ChannelDatum, GuardParams, GuardState}

pub const wallet_hash =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

pub const wallet_token = "mandate"

pub const guard_hash =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

pub const channel_hash =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

pub const vesting_hash =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

pub const approver =
  #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

pub const payee =
  #"e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0e0"

pub const attacker =
  #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

/// The agent's ed25519 public key (test seed 0x07 * 32).
pub const agent_vk =
  #"ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c"

/// Voucher: channel `channel_id_1`, cumulative 3 ADA.
pub const sig_id1_3m =
  #"48340fd5f61695078bf1f5ab5bb40f598e74de3a750992c5a75a0e90804174eb06e1e0c5f96ac130e29c7cbac5919666a421e40740b2d64df40b187368326c0c"

/// Voucher: channel `channel_id_1`, cumulative 5 ADA.
pub const sig_id1_5m =
  #"7631ccc7ce1417230c807e2d90410df2b3170eead332838ab93a8efdc47867995f2a75d773ed0ee422819f28fc00b2377ded627d2a2950cd47463c92882fd50e"

/// Voucher: channel `channel_id_2`, cumulative 3 ADA.
pub const sig_id2_3m =
  #"eae7d917df01ec4786017ab166f6688b996e19d9f4f1e45b7dc5669d79cb5f5053f98f57cd2def90fe7286732e1b6357dbdc5c61124ccd175e7748d4aec40b01"

pub const channel_id_1 =
  #"0101010101010101010101010101010101010101010101010101010101010101"

pub const channel_id_2 =
  #"0202020202020202020202020202020202020202020202020202020202020202"

pub const ada = 1_000_000

pub const hour = 3_600_000

pub fn agent() -> ByteArray {
  blake2b_224(agent_vk)
}

pub fn wallet_address() -> Address {
  Address { payment_credential: Script(wallet_hash), stake_credential: None }
}

pub fn channel_address() -> Address {
  Address { payment_credential: Script(channel_hash), stake_credential: None }
}

pub fn key_address(key: ByteArray) -> Address {
  Address { payment_credential: VerificationKey(key), stake_credential: None }
}

/// Guard parameters: 100 ADA per rolling 6 h (six 1 h buckets), 15 min
/// validity ranges, channels of 1 h to 7 days to `payee` only.
pub fn params() -> GuardParams {
  GuardParams {
    agent: agent(),
    voucher_key: agent_vk,
    approver,
    cap: 100 * ada,
    bucket_ms: hour,
    buckets: 6,
    max_range_ms: 900_000,
    session_expiry: 1_000 * hour,
    channel_hash,
    payees: [key_address(payee)],
    min_ttl: hour,
    max_ttl: 168 * hour,
  }
}

pub fn ref(i: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: i,
  }
}

/// A mandate wallet UTxO holding `lovelace` with `state` as the guard's data.
pub fn wallet_output(lovelace: Int, state: GuardState) -> Output {
  let guard_data: Data = state
  Output {
    address: wallet_address(),
    value: from_lovelace(lovelace) |> add(wallet_hash, wallet_token, 1),
    datum: InlineDatum(
      WalletDatum { spenders: [Pair(guard_hash, guard_data)], depositors: [] },
    ),
    reference_script: None,
  }
}

pub fn wallet_input(lovelace: Int, state: GuardState) -> Input {
  Input { output_reference: ref(0), output: wallet_output(lovelace, state) }
}

pub fn pay(key: ByteArray, lovelace: Int) -> Output {
  Output {
    address: key_address(key),
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// A transaction valid in `[lower, upper]`, signed by `signers`.
pub fn tx(
  inputs: List<Input>,
  outputs: List<Output>,
  lower: Int,
  upper: Int,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: inputs,
    outputs: outputs,
    validity_range: interval.between(lower, upper),
    extra_signatories: signers,
  }
}

pub fn channel_datum(id: ByteArray, claimed: Int, timeout: Int) -> ChannelDatum {
  ChannelDatum {
    payee,
    agent_vk,
    wallet_token,
    channel_id: id,
    claimed,
    timeout,
  }
}

pub fn channel_output(lovelace: Int, d: ChannelDatum) -> Output {
  let raw: Data = d
  Output {
    address: channel_address(),
    value: from_lovelace(lovelace),
    datum: InlineDatum(raw),
    reference_script: None,
  }
}
