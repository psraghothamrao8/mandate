//// `mandate_guard`: the MANDATE spender script for a contracts-library smart
//// wallet. It runs (withdraw-0) on every `Spend` of the wallet, next to the
//// library's own spender scripts (`full_recipient_allow_list`, `fee_cap`).
////
//// It enforces, for every spend:
////   1. a tight validity range (at most `max_range_ms` wide, both ends finite);
////   2. a rolling velocity cap: the wallet's lovelace outflow over the last
////      `buckets * bucket_ms` may exceed `cap` only if the approver co-signs;
////   3. an agent session: after `session_expiry` the agent alone cannot spend;
////   4. recipients: every lovelace that leaves the wallet reaches an
////      allow-listed payee or a channel; nothing leaves as a deposit or
////      donation (the library's `no_hidden_outflows`). Fee-sponsor change is
////      not wallet money and is not restricted;
////   5. channel opens: at most one `voucher_channel` output, whose whole datum
////      is pinned (allow-listed payee, the agent's key, this wallet as the
////      return wallet, nothing claimed, a deterministic id, a bounded timeout).
////
//// State (`GuardState`) lives in the wallet datum under this script's hash and
//// is advanced by every spend.

use aiken/cbor
use aiken/collection/list
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal
use contracts_library/smart_wallet/withdrawal_scripts/hidden_outflow_logic.{
  no_hidden_outflows,
}
use mandate/types.{ChannelDatum, GuardParams, GuardState}
use mandate/fixtures.{
  ada, approver, attacker, channel_datum, channel_output, guard_hash, hour,
  pay, payee, ref, wallet_input, wallet_output,
}
use mandate/velocity

validator mandate_guard(
  wallet: Credential,
  wallet_token_name: AssetName,
  params: GuardParams,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(data) {
        expect state: GuardState = data
        params_valid(params) && velocity.initial_valid(state, params.buckets)
      },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_spend(self, wallet, wallet_token_name, own_hash, params)
  }

  else(_) {
    fail
  }
}

/// Whether the parameters describe a usable guard.
pub fn params_valid(p: GuardParams) -> Bool {
  and {
    p.cap >= 0,
    p.bucket_ms > 0,
    p.buckets > 0,
    p.max_range_ms > 0,
    p.min_ttl > 0,
    p.max_ttl >= p.min_ttl,
  }
}

/// The full per-spend check (exported for the unit tests).
pub fn validate_spend(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  p: GuardParams,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  expect current: GuardState =
    withdrawal.own_withdrawal_data_in(self, wallet, wallet_token_name, own_hash)
  expect next: GuardState =
    withdrawal.own_withdrawal_data(self, wallet, wallet_token_name, own_hash)

  let outflow = net_outflow(self, wallet, wallet_token_name)
  let expected = velocity.advance(current, p.buckets, lower / p.bucket_ms, outflow)
  let approver_signed = list.has(self.extra_signatories, p.approver)
  let within_cap = velocity.window_total(expected) <= p.cap

  and {
    params_valid(p),
    upper - lower <= p.max_range_ms,
    outflow >= 0,
    next == expected,
    // Over the cap, or after the agent's session, a human must co-sign.
    or {
      approver_signed,
      and {
        within_cap,
        upper <= p.session_expiry,
      },
    },
    // Wallet money only reaches allow-listed payees or the pinned channel.
    // (In + sponsor = payees + others + fee, so others < sponsor: nobody
    // else can receive a single lovelace of the wallet's.)
    allowed_paid(self, p) >= outflow,
    no_hidden_outflows(self),
    channel_opens_valid(self, wallet, wallet_token_name, p, lower, upper),
  }
}

/// Lovelace paid to allow-listed payees and to the channel script.
fn allowed_paid(self: Transaction, p: GuardParams) -> Int {
  list.foldl(
    self.outputs,
    0,
    fn(o, acc) {
      if list.has(p.payees, o.address) || o.address.payment_credential == Script(
        p.channel_hash,
      ) {
        acc + assets.lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

/// Lovelace that leaves the wallet in this transaction.
fn net_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Int {
  let input =
    sum_at_credential(
      list.map(self.inputs, fn(i) { i.output }),
      wallet,
      wallet_token_name,
    )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.lovelace_of(input) - assets.lovelace_of(output)
}

/// Every output at the channel script must be the single, fully pinned channel
/// this spend is allowed to open.
pub fn channel_opens_valid(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  p: GuardParams,
  lower: Int,
  upper: Int,
) -> Bool {
  let channel_outputs =
    list.filter(
      self.outputs,
      fn(o) { o.address.payment_credential == Script(p.channel_hash) },
    )
  when channel_outputs is {
    [] -> True
    [channel] -> {
      expect Some(wallet_input) =
        list.find(self.inputs, fn(i) { is_wallet(i.output, wallet, wallet_token_name) })
      expect InlineDatum(raw) = channel.datum
      expect d: ChannelDatum = raw
      and {
        channel.address == Address {
          payment_credential: Script(p.channel_hash),
          stake_credential: None,
        },
        channel.reference_script == None,
        list.length(assets.flatten(channel.value)) == 1,
        list.any(
          p.payees,
          fn(a) { a.payment_credential == VerificationKey(d.payee) },
        ),
        d.agent_vk == p.voucher_key,
        d.wallet_token == wallet_token_name,
        d.claimed == 0,
        d.channel_id == blake2b_256(cbor.serialise(wallet_input.output_reference)),
        d.timeout >= upper + p.min_ttl,
        d.timeout <= lower + p.max_ttl,
      }
    }
    // A second "shadow" channel in the same spend is never allowed.
    _ -> False
  }
}

fn is_wallet(o: Output, wallet: Credential, wallet_token_name: AssetName) -> Bool {
  expect Script(wallet_hash) = wallet
  o.address.payment_credential == wallet && assets.has_nft(
    o.value,
    wallet_hash,
    wallet_token_name,
  )
}

// ----------------------------------------------------------------- tests


const t0 = 500 * hour

const wallet_credential = Script(fixtures.wallet_hash)

fn run(self: Transaction) -> Bool {
  validate_spend(
    self,
    wallet_credential,
    fixtures.wallet_token,
    guard_hash,
    fixtures.params(),
  )
}

/// The agent pays `amount` to `payee` from a 1,000 ADA wallet whose guard
/// state is `before`; the continuation carries the correctly advanced state.
fn agent_pays(
  before: GuardState,
  amount: Int,
  lower: Int,
  upper: Int,
  signers: List<ByteArray>,
) -> Transaction {
  let after = velocity.advance(before, 6, lower / hour, amount)
  fixtures.tx(
    [wallet_input(1_000 * ada, before)],
    [pay(payee, amount), wallet_output(1_000 * ada - amount, after)],
    lower,
    upper,
    signers,
  )
}

test agent_pays_within_mandate() {
  run(agent_pays(velocity.initial(6), 30 * ada, t0, t0 + 600_000, [fixtures.agent()]))
}

test smurfing_crosses_rolling_cap_without_approver() fail {
  // Two earlier 40 ADA spends in this hour; a third pushes the window to 110.
  let before = GuardState { ring: [80 * ada, 0, 0, 0, 0, 0], head: 500 }
  run(agent_pays(before, 30 * ada, t0, t0 + 600_000, [fixtures.agent()]))
}

test smurfing_passes_with_approver_cosign() {
  let before = GuardState { ring: [80 * ada, 0, 0, 0, 0, 0], head: 500 }
  run(
    agent_pays(
      before,
      30 * ada,
      t0,
      t0 + 600_000,
      [fixtures.agent(), approver],
    ),
  )
}

test fixed_period_boundary_trick_rejected() fail {
  // 90 ADA spent in the previous hour: a fixed hourly limit would reset now,
  // the rolling window does not.
  let before = GuardState { ring: [90 * ada, 0, 0, 0, 0, 0], head: 499 }
  run(agent_pays(before, 30 * ada, t0, t0 + 600_000, [fixtures.agent()]))
}

test spend_ages_out_of_window() {
  // 90 ADA spent six hours ago has left the window.
  let before = GuardState { ring: [90 * ada, 0, 0, 0, 0, 0], head: 494 }
  run(agent_pays(before, 30 * ada, t0, t0 + 600_000, [fixtures.agent()]))
}

test clock_jump_with_wide_validity_range_rejected() fail {
  run(agent_pays(velocity.initial(6), 30 * ada, t0, t0 + 24 * hour, [fixtures.agent()]))
}

test session_expired_agent_alone_rejected() fail {
  let late = 1_001 * hour
  run(agent_pays(velocity.initial(6), 1 * ada, late, late + 600_000, [fixtures.agent()]))
}

test session_expired_approver_can_still_spend() {
  let late = 1_001 * hour
  run(agent_pays(velocity.initial(6), 1 * ada, late, late + 600_000, [approver]))
}

test state_reset_by_spender_rejected() fail {
  // The agent tries to wipe the ring in the continuation datum.
  let before = GuardState { ring: [80 * ada, 0, 0, 0, 0, 0], head: 500 }
  run(
    fixtures.tx(
      [wallet_input(1_000 * ada, before)],
      [
        pay(payee, 30 * ada),
        wallet_output(970 * ada, velocity.initial(6)),
      ],
      t0,
      t0 + 600_000,
      [fixtures.agent()],
    ),
  )
}

test prompt_injected_payout_to_unlisted_address_rejected() fail {
  let before = velocity.initial(6)
  let after = velocity.advance(before, 6, t0 / hour, 30 * ada)
  run(
    fixtures.tx(
      [wallet_input(1_000 * ada, before)],
      [pay(attacker, 30 * ada), wallet_output(970 * ada, after)],
      t0,
      t0 + 600_000,
      [fixtures.agent()],
    ),
  )
}

test payout_split_between_payee_and_attacker_rejected() fail {
  let before = velocity.initial(6)
  let after = velocity.advance(before, 6, t0 / hour, 30 * ada)
  run(
    fixtures.tx(
      [wallet_input(1_000 * ada, before)],
      [pay(payee, 20 * ada), pay(attacker, 10 * ada), wallet_output(970 * ada, after)],
      t0,
      t0 + 600_000,
      [fixtures.agent()],
    ),
  )
}

test fee_sponsor_change_is_not_a_payout() {
  // The agent's own UTxO pays the fee and takes its change back.
  let before = velocity.initial(6)
  let after = velocity.advance(before, 6, t0 / hour, 30 * ada)
  let sponsor =
    Input { output_reference: ref(1), output: pay(fixtures.agent(), 5 * ada) }
  run(
    fixtures.tx(
      [wallet_input(1_000 * ada, before), sponsor],
      [
        pay(payee, 30 * ada),
        pay(fixtures.agent(), 4 * ada),
        wallet_output(970 * ada, after),
      ],
      t0,
      t0 + 600_000,
      [fixtures.agent()],
    ),
  )
}

test backdated_bucket_rejected() fail {
  let before = GuardState { ring: [1, 0, 0, 0, 0, 0], head: 501 }
  run(agent_pays(before, 1 * ada, t0, t0 + 600_000, [fixtures.agent()]))
}

// --- channel opens

fn open_with(outputs: List<Output>, amount: Int) -> Transaction {
  let before = velocity.initial(6)
  let after = velocity.advance(before, 6, t0 / hour, amount)
  fixtures.tx(
    [wallet_input(1_000 * ada, before)],
    list.concat(outputs, [wallet_output(1_000 * ada - amount, after)]),
    t0,
    t0 + 600_000,
    [fixtures.agent()],
  )
}

fn good_id() -> ByteArray {
  blake2b_256(cbor.serialise(ref(0)))
}

fn good_channel() -> ChannelDatum {
  channel_datum(good_id(), 0, t0 + 600_000 + 2 * hour)
}

test channel_open_with_pinned_datum() {
  run(open_with([channel_output(20 * ada, good_channel())], 20 * ada))
}

test shadow_channel_in_same_spend_rejected() fail {
  run(
    open_with(
      [
        channel_output(20 * ada, good_channel()),
        channel_output(20 * ada, ChannelDatum { ..good_channel(), payee: attacker }),
      ],
      40 * ada,
    ),
  )
}

test channel_to_unlisted_payee_rejected() fail {
  run(
    open_with(
      [channel_output(20 * ada, ChannelDatum { ..good_channel(), payee: attacker })],
      20 * ada,
    ),
  )
}

test channel_returning_to_other_wallet_rejected() fail {
  run(
    open_with(
      [
        channel_output(
          20 * ada,
          ChannelDatum { ..good_channel(), wallet_token: "attacker" },
        ),
      ],
      20 * ada,
    ),
  )
}

test channel_opened_precharged_rejected() fail {
  run(
    open_with(
      [channel_output(20 * ada, ChannelDatum { ..good_channel(), claimed: 1 })],
      20 * ada,
    ),
  )
}

test channel_timeout_too_short_rejected() fail {
  run(
    open_with(
      [
        channel_output(
          20 * ada,
          ChannelDatum { ..good_channel(), timeout: t0 + 600_000 + 60_000 },
        ),
      ],
      20 * ada,
    ),
  )
}

test channel_timeout_griefing_too_long_rejected() fail {
  run(
    open_with(
      [
        channel_output(
          20 * ada,
          ChannelDatum { ..good_channel(), timeout: t0 + 400 * hour },
        ),
      ],
      20 * ada,
    ),
  )
}

test channel_with_reused_id_rejected() fail {
  run(
    open_with(
      [
        channel_output(
          20 * ada,
          ChannelDatum { ..good_channel(), channel_id: fixtures.channel_id_1 },
        ),
      ],
      20 * ada,
    ),
  )
}

test channel_with_foreign_signing_key_rejected() fail {
  run(
    open_with(
      [
        channel_output(
          20 * ada,
          ChannelDatum { ..good_channel(), agent_vk: #"00" },
        ),
      ],
      20 * ada,
    ),
  )
}

// The off-chain SDK derives channel ids the same way (off-chain/src/voucher.ts,
// asserted against these values in off-chain/src/mandate.test.ts).
test channel_id_encoding_matches_sdk_small_index() {
  blake2b_256(cbor.serialise(ref(0))) == #"a2e5e227858e84f1a8f9b0c1246e6cbc9336d707d43ba43d0e1cb7c51c45f4c9"
}

test channel_id_encoding_matches_sdk_large_index() {
  let r =
    OutputReference {
      transaction_id: #"abababababababababababababababababababababababababababababababab",
      output_index: 30,
    }
  blake2b_256(cbor.serialise(r)) == #"74ed762688f4876ab5b7ced835204f401b7e43f383237795ba010f64879856a4"
}
