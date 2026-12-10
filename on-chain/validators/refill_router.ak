//// `refill_router`: the beneficiary of the agent's working-capital stream.
////
//// The owner locks a budget in a contracts-library linear vesting contract
//// with this script's credential as the beneficiary. The vesting validator
//// accepts a script beneficiary when the script runs as a withdraw-0 in the
//// claiming transaction, so this script decides where a claim may go: every
//// lovelace that leaves the vesting contract must land, in the same
//// transaction, in the one mandate wallet identified by its NFT. Nobody, not
//// the agent and not the person who submits the claim, can take the stream
//// anywhere else.

use aiken/collection/list
use cardano/address.{Credential, Script} as cardano_address
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate, RegisterCredential}
use cardano/transaction.{Input, NoDatum, Output, Transaction}
use mandate/fixtures.{ada, attacker, hour, pay, ref, vesting_hash, wallet_hash, wallet_output, wallet_token}
use mandate/velocity

validator refill_router(
  wallet_policy: PolicyId,
  wallet_token_name: AssetName,
  vesting_hash: ByteArray,
) {
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    // Registration only: once registered, it can never be unregistered, so
    // the stream can never be orphaned.
    when certificate is {
      RegisterCredential { .. } -> True
      _ -> False
    }
  }

  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    validate_refill(self, wallet_policy, wallet_token_name, vesting_hash)
  }

  else(_) {
    fail
  }
}

pub fn validate_refill(
  self: Transaction,
  wallet_policy: PolicyId,
  wallet_token_name: AssetName,
  vesting_hash: ByteArray,
) -> Bool {
  let spent = list.map(self.inputs, fn(i) { i.output })
  let claimed =
    lovelace_at(spent, Script(vesting_hash)) - lovelace_at(
      self.outputs,
      Script(vesting_hash),
    )
  let wallet_in = wallet_lovelace(spent, wallet_policy, wallet_token_name)
  let wallet_out = wallet_lovelace(self.outputs, wallet_policy, wallet_token_name)
  and {
    wallet_in > 0,
    wallet_out - wallet_in >= claimed,
  }
}

fn lovelace_at(outputs: List<Output>, credential: Credential) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address.payment_credential == credential {
        acc + assets.lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

fn wallet_lovelace(
  outputs: List<Output>,
  wallet_policy: PolicyId,
  wallet_token_name: AssetName,
) -> Int {
  list.foldl(
    outputs,
    0,
    fn(o, acc) {
      if o.address.payment_credential == Script(wallet_policy) && assets.has_nft(
        o.value,
        wallet_policy,
        wallet_token_name,
      ) {
        acc + assets.lovelace_of(o.value)
      } else {
        acc
      }
    },
  )
}

// ----------------------------------------------------------------- tests

fn vesting_output(lovelace: Int) -> Output {
  Output {
    address: cardano_address.from_script(vesting_hash),
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn refill(
  vest_in: Int,
  vest_out: Int,
  wallet_before: Option<Int>,
  extra: List<Output>,
  wallet_after: Int,
) -> Bool {
  let wallet_inputs =
    when wallet_before is {
      Some(l) -> [Input { output_reference: ref(0), output: wallet_output(l, velocity.initial(6)) }]
      None -> []
    }
  let vest_outputs =
    if vest_out > 0 {
      [vesting_output(vest_out)]
    } else {
      []
    }
  let wallet_outputs =
    if wallet_after > 0 {
      [wallet_output(wallet_after, velocity.initial(6))]
    } else {
      []
    }
  validate_refill(
    fixtures.tx(
      [Input { output_reference: ref(3), output: vesting_output(vest_in) }, ..wallet_inputs],
      list.concat(list.concat(vest_outputs, wallet_outputs), extra),
      hour,
      hour + 600_000,
      [],
    ),
    wallet_hash,
    wallet_token,
    vesting_hash,
  )
}

test claim_routed_into_wallet() {
  // 40 ADA vested out of 100: all 40 land in the wallet.
  refill(100 * ada, 60 * ada, Some(10 * ada), [], 50 * ada)
}

test claim_routed_to_agent_rejected() fail {
  refill(100 * ada, 60 * ada, Some(10 * ada), [pay(attacker, 40 * ada)], 10 * ada)
}

test claim_partly_skimmed_rejected() fail {
  refill(100 * ada, 60 * ada, Some(10 * ada), [pay(attacker, 1 * ada)], 49 * ada)
}

test claim_without_wallet_rejected() fail {
  refill(100 * ada, 60 * ada, None, [pay(attacker, 40 * ada)], 0)
}
