//// `voucher_channel`: a one-way payment channel from a mandate wallet to one
//// payee (a paid API, an MCP tool, a vendor).
////
//// The agent opens it with a wallet `Spend` (so the opening is checked by
//// `mandate_guard`), then pays per call off-chain by signing vouchers:
//// ed25519 over `"MANDATE_V1" || channel script hash || channel_id ||
//// cumulative (8-byte big endian)`. The payee redeems the latest voucher
//// whenever it likes. After `timeout` anyone may close the channel, and the
//// whole remainder must go back into the exact wallet it came from.

use aiken/collection/list
use aiken/crypto.{ScriptHash, verify_ed25519_signature}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use mandate/fixtures.{
  ada, attacker, channel_datum, channel_hash, channel_id_1,
  channel_output, hour, pay, payee, ref, sig_id1_3m, sig_id1_5m, sig_id2_3m,
  wallet_hash, wallet_output,
}
use mandate/types.{ChannelDatum, ChannelRedeemer, Close, Redeem, voucher_domain}
use mandate/velocity

validator voucher_channel(wallet_policy: PolicyId) {
  spend(
    datum: Option<ChannelDatum>,
    redeemer: ChannelRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own_input) =
      list.find(self.inputs, fn(i) { i.output_reference == own_ref })
    let own_address = own_input.output.address
    expect Script(own_hash) = own_address.payment_credential
    // One channel per transaction: no double satisfaction between channels.
    let channel_inputs =
      list.filter(
        self.inputs,
        fn(i) { i.output.address.payment_credential == Script(own_hash) },
      )
    expect [_] = channel_inputs
    let locked = assets.lovelace_of(own_input.output.value)
    when redeemer is {
      Redeem { cumulative, signature } ->
        validate_redeem(self, d, own_hash, own_address, locked, cumulative, signature)
      Close -> validate_close(self, d, wallet_policy, locked)
    }
  }

  else(_) {
    fail
  }
}

/// The exact bytes the agent signs for a voucher.
pub fn voucher_message(
  channel_hash: ScriptHash,
  channel_id: ByteArray,
  cumulative: Int,
) -> ByteArray {
  voucher_domain
    |> bytearray.concat(channel_hash)
    |> bytearray.concat(channel_id)
    |> bytearray.concat(bytearray.from_int_big_endian(cumulative, 8))
}

pub fn validate_redeem(
  self: Transaction,
  d: ChannelDatum,
  own_hash: ScriptHash,
  own_address: Address,
  locked: Int,
  cumulative: Int,
  signature: ByteArray,
) -> Bool {
  let delta = cumulative - d.claimed
  let remaining = locked - delta
  let paid_to_payee =
    list.foldl(
      self.outputs,
      0,
      fn(o, acc) {
        if o.address.payment_credential == VerificationKey(d.payee) {
          acc + assets.lovelace_of(o.value)
        } else {
          acc
        }
      },
    )
  let continuations =
    list.filter(
      self.outputs,
      fn(o) { o.address.payment_credential == Script(own_hash) },
    )
  let continuation_ok =
    if remaining > 0 {
      when continuations is {
        [c] -> {
          expect InlineDatum(raw) = c.datum
          expect next: ChannelDatum = raw
          and {
            c.address == own_address,
            c.reference_script == None,
            assets.lovelace_of(c.value) >= remaining,
            next == ChannelDatum { ..d, claimed: cumulative },
          }
        }
        _ -> False
      }
    } else {
      continuations == []
    }
  and {
    // Only forward: an old or replayed voucher is worthless.
    cumulative > d.claimed,
    remaining >= 0,
    bytearray.length(d.agent_vk) == 32,
    verify_ed25519_signature(
      d.agent_vk,
      voucher_message(own_hash, d.channel_id, cumulative),
      signature,
    ),
    list.has(self.extra_signatories, d.payee),
    paid_to_payee >= delta,
    continuation_ok,
  }
}

pub fn validate_close(
  self: Transaction,
  d: ChannelDatum,
  wallet_policy: PolicyId,
  locked: Int,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  let in_wallet = wallet_lovelace(list.map(self.inputs, fn(i) { i.output }), wallet_policy, d.wallet_token)
  let out_wallet = wallet_lovelace(self.outputs, wallet_policy, d.wallet_token)
  and {
    lower >= d.timeout,
    // The wallet NFT is spent and comes back holding the whole remainder.
    in_wallet > 0,
    out_wallet >= in_wallet + locked,
  }
}

/// Lovelace in the NFT-bearing mandate wallet UTxO(s) among `outputs`.
fn wallet_lovelace(
  outputs: List<Output>,
  wallet_policy: PolicyId,
  wallet_token: ByteArray,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address.payment_credential == Script(wallet_policy) && assets.has_nft(
        o.value,
        wallet_policy,
        wallet_token,
      ) {
        acc + assets.lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

// ----------------------------------------------------------------- tests

const timeout = 900 * hour

fn channel_in(lovelace: Int, claimed: Int) -> Input {
  Input {
    output_reference: ref(5),
    output: channel_output(lovelace, channel_datum(channel_id_1, claimed, timeout)),
  }
}

fn spend_channel(
  r: ChannelRedeemer,
  inputs: List<Input>,
  outputs: List<Output>,
  lower: Int,
  signers: List<ByteArray>,
) -> Bool {
  voucher_channel.spend(
    wallet_hash,
    Some(channel_datum(channel_id_1, 0, timeout)),
    r,
    ref(5),
    fixtures.tx(inputs, outputs, lower, lower + 600_000, signers),
  )
}

fn next_state(lovelace: Int, claimed: Int) -> Output {
  channel_output(lovelace, channel_datum(channel_id_1, claimed, timeout))
}

test payee_redeems_latest_voucher() {
  spend_channel(
    Redeem { cumulative: 3 * ada, signature: sig_id1_3m },
    [channel_in(20 * ada, 0)],
    [pay(payee, 3 * ada), next_state(17 * ada, 3 * ada)],
    10 * hour,
    [payee],
  )
}

test voucher_message_layout() {
  let expected =
    #"4d414e444154455f5631"
      |> bytearray.concat(channel_hash)
      |> bytearray.concat(channel_id_1)
      |> bytearray.concat(#"00000000002dc6c0")
  voucher_message(channel_hash, channel_id_1, 3 * ada) == expected
}

test voucher_replay_at_claimed_rejected() fail {
  // Datum says 3 ADA were already claimed; the same voucher again pays nothing.
  voucher_channel.spend(
    wallet_hash,
    Some(channel_datum(channel_id_1, 3 * ada, timeout)),
    Redeem { cumulative: 3 * ada, signature: sig_id1_3m },
    ref(5),
    fixtures.tx(
      [channel_in(17 * ada, 3 * ada)],
      [pay(payee, 0), next_state(17 * ada, 3 * ada)],
      10 * hour,
      10 * hour + 600_000,
      [payee],
    ),
  )
}

test voucher_from_other_channel_rejected() fail {
  // A valid signature, but for channel 2: worthless here.
  spend_channel(
    Redeem { cumulative: 3 * ada, signature: sig_id2_3m },
    [channel_in(20 * ada, 0)],
    [pay(payee, 3 * ada), next_state(17 * ada, 3 * ada)],
    10 * hour,
    [payee],
  )
}

test voucher_amount_inflated_rejected() fail {
  // The 3 ADA voucher presented as if it said 5 ADA.
  spend_channel(
    Redeem { cumulative: 5 * ada, signature: sig_id1_3m },
    [channel_in(20 * ada, 0)],
    [pay(payee, 5 * ada), next_state(15 * ada, 5 * ada)],
    10 * hour,
    [payee],
  )
}

test second_voucher_redeems_the_difference() {
  voucher_channel.spend(
    wallet_hash,
    Some(channel_datum(channel_id_1, 3 * ada, timeout)),
    Redeem { cumulative: 5 * ada, signature: sig_id1_5m },
    ref(5),
    fixtures.tx(
      [channel_in(17 * ada, 3 * ada)],
      [pay(payee, 2 * ada), next_state(15 * ada, 5 * ada)],
      10 * hour,
      10 * hour + 600_000,
      [payee],
    ),
  )
}

test redeem_without_payee_signature_rejected() fail {
  spend_channel(
    Redeem { cumulative: 3 * ada, signature: sig_id1_3m },
    [channel_in(20 * ada, 0)],
    [pay(payee, 3 * ada), next_state(17 * ada, 3 * ada)],
    10 * hour,
    [attacker],
  )
}

test redeem_skimming_the_continuation_rejected() fail {
  // Payee takes 3 ADA by voucher plus 5 more from the channel balance.
  spend_channel(
    Redeem { cumulative: 3 * ada, signature: sig_id1_3m },
    [channel_in(20 * ada, 0)],
    [pay(payee, 8 * ada), next_state(12 * ada, 3 * ada)],
    10 * hour,
    [payee],
  )
}

test redeem_rewriting_timeout_rejected() fail {
  spend_channel(
    Redeem { cumulative: 3 * ada, signature: sig_id1_3m },
    [channel_in(20 * ada, 0)],
    [
      pay(payee, 3 * ada),
      channel_output(
        17 * ada,
        ChannelDatum { ..channel_datum(channel_id_1, 3 * ada, timeout), timeout: timeout * 9 },
      ),
    ],
    10 * hour,
    [payee],
  )
}

fn wallet_in(lovelace: Int) -> Input {
  Input { output_reference: ref(0), output: wallet_output(lovelace, velocity.initial(6)) }
}

test close_after_timeout_returns_everything_to_wallet() {
  spend_channel(
    Close,
    [wallet_in(100 * ada), channel_in(17 * ada, 3 * ada)],
    [wallet_output(117 * ada, velocity.initial(6))],
    timeout,
    [],
  )
}

test close_before_timeout_rejected() fail {
  spend_channel(
    Close,
    [wallet_in(100 * ada), channel_in(17 * ada, 3 * ada)],
    [wallet_output(117 * ada, velocity.initial(6))],
    timeout - hour,
    [],
  )
}

test close_diverting_remainder_rejected() fail {
  spend_channel(
    Close,
    [wallet_in(100 * ada), channel_in(17 * ada, 3 * ada)],
    [wallet_output(100 * ada, velocity.initial(6)), pay(attacker, 17 * ada)],
    timeout,
    [],
  )
}

test close_burning_remainder_as_fee_rejected() fail {
  spend_channel(
    Close,
    [wallet_in(100 * ada), channel_in(17 * ada, 3 * ada)],
    [wallet_output(110 * ada, velocity.initial(6))],
    timeout,
    [],
  )
}

test close_without_wallet_rejected() fail {
  spend_channel(Close, [channel_in(17 * ada, 3 * ada)], [pay(attacker, 17 * ada)], timeout, [])
}

test two_channels_in_one_tx_rejected() fail {
  let other = Input { ..channel_in(20 * ada, 0), output_reference: ref(6) }
  spend_channel(
    Redeem { cumulative: 3 * ada, signature: sig_id1_3m },
    [channel_in(20 * ada, 0), other],
    [pay(payee, 3 * ada), next_state(17 * ada, 3 * ada), next_state(20 * ada, 0)],
    10 * hour,
    [payee],
  )
}
