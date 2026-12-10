# MANDATE protocol

MANDATE gives an AI agent a Cardano treasury it can actually use: it can pay
providers, stream micro-payments per API call, and get topped up over time.
What it cannot do is break the mandate it was given, whatever it is told. A
prompt injection, a hijacked tool or a stolen hot key can cost at most what
the mandate allows in one rolling window. It can never cost the vault.

The rules are enforced by validators, not by the agent's software.

## Actors

| Actor | Key | Can |
|---|---|---|
| Owner | cold key, smart-wallet `admin` | create the mandate, fund it, stream budget, change permissions, close and sweep the wallet |
| Agent | hot payment key + ed25519 voucher key | spend within the mandate alone; open channels; sign vouchers |
| Approver | human hot key | co-sign escalations (over the cap, after the agent's session) |
| Payee | payment key | receive payments; redeem vouchers from its channel |
| Anyone | none | top up the wallet, trigger a budget refill, close an expired channel |

## Pieces

From **contracts-library** (used as designed, unmodified):

- **Smart wallet** (`smart_wallet`): the vault. A wallet NFT identifies it;
  spends need M of N member signatures (read from Settings) plus every
  delegated spender script in its datum.
- **Settings** (`settings`): holds the wallet's signer set
  `{agent, approver}`, threshold 1. Changes go through propose, then apply
  after a delay, authorised by the owner.
- **`fee_cap`** spender: bounds the fee of every wallet spend.
- **`asset_allow_list`** spender with an empty list: no native asset may leave
  the wallet. Added to the live preprod wallet by the owner with the library's
  `UpdatePermissions`; new wallets get it at mint.
- **Linear vesting**: the working-capital stream, beneficiary
  `refill_router`, locker the owner.
- `hidden_outflow_logic.no_hidden_outflows` (Aiken library), reused by the guard.

New in MANDATE:

- `mandate_guard`: a stateful smart-wallet spender script.
- `voucher_channel`: a one-way payment channel validator.
- `refill_router`: a withdraw-0 script, the vesting beneficiary.

Parameter dependencies (no cycles): wallet ← seed, settings, owner;
channel ← wallet hash; guard ← wallet, channel hash; router ← wallet hash,
vesting hash.

## `mandate_guard`

Parameters: `wallet` (script credential), `wallet_token_name`, and
`GuardParams { agent, voucher_key, approver, cap, bucket_ms, buckets,
max_range_ms, session_expiry, channel_hash, payees, min_ttl, max_ttl }`.

State (in the wallet datum's `spenders` map under the guard's hash):
`GuardState { ring: List<Int>, head: Int }`, `buckets` entries, newest first.

`publish` (registration, when the wallet is minted or the guard is added):
parameters sane and the initial state is `buckets` zeros with `head = 0`.
Unregistration follows the library's `reference_publish` rules.

`withdraw` (every wallet `Spend`), with `lower`/`upper` the validity bounds
and `outflow` = wallet lovelace in − wallet lovelace out:

1. Both bounds finite and `upper − lower ≤ max_range_ms`.
2. `outflow ≥ 0`.
3. `next == advance(current, buckets, lower / bucket_ms, outflow)`: the ring
   shifts by the number of buckets elapsed (capped at `buckets`), the newest
   bucket is charged, and a bucket older than `head` fails.
4. Either the approver signed, or the window total is `≤ cap` and
   `upper ≤ session_expiry`.
5. `allowed_paid ≥ outflow`, where `allowed_paid` is the lovelace sent to
   addresses in `payees` or to the channel script. Value conservation then
   gives every other recipient less than the non-wallet inputs they
   brought: the agent's fee change is fine, a single lovelace of wallet
   money to anyone else is not.
6. `no_hidden_outflows`: no deposits, proposals or donations.
7. At most one output at the channel script. If there is one, its inline
   datum is fully pinned: payee is the payment key of an allow-listed address,
   `agent_vk == voucher_key`, `wallet_token == wallet_token_name`,
   `claimed == 0`, `channel_id == blake2b_256(cbor(wallet input ref))`,
   `upper + min_ttl ≤ timeout ≤ lower + max_ttl`, ada only, no stake
   credential, no reference script.

Why a ring and not the library's period limit: a fixed period resets on a
boundary, so a full budget at 23:59 and another at 00:01 both pass. The ring
measures any window of `buckets × bucket_ms`, wherever it starts.

## `voucher_channel`

Parameter: `wallet_policy`. Datum: `ChannelDatum { payee, agent_vk,
wallet_token, channel_id, claimed, timeout }`.

A voucher is an ed25519 signature by `agent_vk` over
`"MANDATE_V1" || channel script hash || channel_id || u64be(cumulative)`.

Common: exactly one input at the channel script in the transaction.

`Redeem { cumulative, signature }`:

- `cumulative > claimed`, signature valid, payee signed the transaction;
- the payee's key receives at least `cumulative − claimed`;
- if lovelace remains, exactly one continuation at the same address with the
  same datum except `claimed = cumulative`, holding at least the remainder;
  otherwise no continuation.

`Close` (anyone): `lower ≥ timeout`; the wallet NFT is spent and the wallet's
lovelace out ≥ wallet in + the channel's whole balance (the fee is paid from
elsewhere). The wallet side uses the library's `Deposit`.

## `refill_router`

Parameters: `wallet_policy`, `wallet_token_name`, `vesting_hash`.

`publish`: `RegisterCredential` only. Once registered it can never be
unregistered, so the stream cannot be orphaned.

`withdraw`: with `claimed` = lovelace leaving the vesting script in the
transaction, the NFT-bearing wallet input exists and the wallet gains at
least `claimed`. The vesting validator accepts the claim because its script
beneficiary runs as a withdraw-0; this script decides where the money goes.

## Transactions

| Transaction | Builder (off-chain/src/tx.ts) | Signed by |
|---|---|---|
| Launch signer set | `launchSignerSetParts` (library `launchParts`) | owner |
| Create mandate | `createMandateParts` (library `walletMintParts`, registers guard + fee cap) | owner |
| Fund | `fundParts` (library `walletDepositParts`) | anyone |
| Stream budget | `streamBudgetParts` (library `lockParts`, registers router) | owner |
| Refill | `refillParts` (library `claimParts` + `walletDepositParts`) | anyone |
| Pay | `payParts` | agent (+ approver to escalate) |
| Open channel | `openChannelParts` | agent (+ approver to escalate) |
| Redeem voucher | `redeemVoucherParts` | payee |
| Close channel | `closeChannelParts` (+ library `Deposit`) | anyone |

## Attacks and where they stop

| Attack | Stopped by | Tests |
|---|---|---|
| Prompt injection pays an attacker | guard rule 5 | `prompt_injected_payout_to_unlisted_address_rejected`, e2e |
| Payout split between payee and attacker | guard rule 5 | `payout_split_between_payee_and_attacker_rejected` |
| Smurfing: many small spends | guard rules 3–4 | `smurfing_crosses_rolling_cap_without_approver`, e2e |
| Fixed-period boundary trick | ring buffer | `fixed_period_boundary_trick_rejected` |
| Clock jump with a wide validity range | guard rule 1 | `clock_jump_with_wide_validity_range_rejected`, e2e |
| Back-dated bucket / state reset | guard rule 3 | `backdated_bucket_rejected`, `state_reset_by_spender_rejected` |
| Stolen agent key after the session | guard rule 4 | `session_expired_agent_alone_rejected` |
| Shadow channel to an attacker | guard rule 7 | `shadow_channel_in_same_spend_rejected`, e2e |
| Channel to an unlisted payee, foreign key, other wallet, pre-charged, reused id | guard rule 7 | `channel_*_rejected` |
| Timeout griefing (too short or too long) | guard rule 7 | `channel_timeout_*_rejected` |
| Voucher replay, other channel, inflated amount, forged | `voucher_channel` Redeem | `voucher_*_rejected`, e2e |
| Payee skims the channel or rewrites its datum | Redeem continuation | `redeem_skimming_the_continuation_rejected`, `redeem_rewriting_timeout_rejected` |
| Close diversion or fee burn | `voucher_channel` Close | `close_diverting_remainder_rejected`, `close_burning_remainder_as_fee_rejected`, e2e |
| Refill spoof: stream claimed elsewhere | `refill_router` | `claim_routed_to_agent_rejected`, `claim_partly_skimmed_rejected`, e2e |
| Excessive fee drain | library `fee_cap` | (library) |
| Native tokens carried out of the wallet | library `asset_allow_list`, empty list | (library) |

## eUTxO-specific checks

- **Double satisfaction.** `voucher_channel` requires exactly one input at its
  own script in the transaction (`two_channels_in_one_tx_rejected`), so one
  payout output can never satisfy two channels. `refill_router` sums every
  input and output at the vesting script and at the wallet, so several claims
  in one transaction must all land in the wallet together. The wallet is
  identified by its unique NFT, so there is only ever one wallet UTxO.
- **Native assets.** The guard measures lovelace; the library
  `asset_allow_list` spender (empty list) rejects any change in a native asset
  class across the wallet's inputs and outputs. A channel output must hold ada
  only (guard rule 7).
- **Fees.** The fee is paid by the transaction's sponsor, bounded by the
  library `fee_cap`; a channel close must return the whole remainder to the
  wallet with the fee paid from elsewhere (`close_burning_remainder_as_fee_rejected`).
- **Channel funds count.** Opening a channel moves lovelace out of the wallet,
  so it is charged to the rolling window like any payment.
- **Voucher binding.** The signed message is
  `"MANDATE_V1" || channel script hash || channel_id || cumulative`: the domain
  tag rules out other signature uses, the script hash ties it to this
  deployment (it depends on the wallet's one-shot seed), and `channel_id`
  (derived from the spent wallet input) to one channel.
- **Time.** Both validity bounds must be finite and at most `max_range_ms`
  apart; an unbounded or wide range fails before any accounting.

## Invariants

- Wallet lovelace only decreases through a `Spend` that satisfies the guard,
  and every lovelace it loses reaches an allow-listed payee or a channel.
- Over any window of `buckets × bucket_ms`, the agent alone moves at most
  `cap` out of the wallet (channels included).
- A channel pays its payee at most what the agent signed for, and everything
  else returns to the same wallet.
- Vested budget only ever lands in the wallet.

## Known limits

- The guard caps lovelace, and the library asset allow-list keeps native
  assets in place: a token sent to the wallet can only leave with the owner's
  `Close`.
- One channel per opening spend and per redeem or close transaction, by design.
- The approver's key is trusted: an approver co-signature lifts the cap.
- The owner key is the root of trust (library `admin`): keep it cold.
