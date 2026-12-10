//// MANDATE on-chain types, shared by the validators, the tests and the
//// off-chain encoders (off-chain/src/mandate/datum.ts mirrors them).

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName}

/// Mutable state of the `mandate_guard` spender script, stored under its own
/// hash in the smart wallet datum's `spenders` map.
///
/// `ring` holds the wallet's lovelace outflow per time bucket, newest first,
/// and always has exactly `buckets` entries. `head` is the index
/// (`validity lower bound / bucket_ms`) of the newest bucket, `0` before the
/// first spend.
pub type GuardState {
  ring: List<Int>,
  head: Int,
}

/// Datum of a `voucher_channel` UTxO: a prepaid stream of lovelace from one
/// mandate wallet to one payee, unlocked by vouchers the agent signs off-chain.
pub type ChannelDatum {
  /// Payment key hash of the provider the agent pays.
  payee: VerificationKeyHash,
  /// The agent's ed25519 voucher key (32 bytes): it signs the vouchers.
  agent_vk: ByteArray,
  /// Asset name of the mandate wallet NFT the remainder returns to.
  wallet_token: AssetName,
  /// `blake2b_256(cbor(wallet input reference))` of the opening spend: unique
  /// per channel, so a voucher for one channel is worthless on any other.
  channel_id: ByteArray,
  /// Cumulative lovelace already paid out to the payee.
  claimed: Int,
  /// POSIX ms after which anyone may close the channel back into the wallet.
  timeout: Int,
}

/// Actions on a channel UTxO.
pub type ChannelRedeemer {
  /// The payee redeems a voucher for a new cumulative total.
  Redeem { cumulative: Int, signature: ByteArray }
  /// After `timeout`, the whole remainder goes back into the mandate wallet.
  Close
}

/// Domain separator for voucher signatures.
pub const voucher_domain = "MANDATE_V1"

/// Compile-time parameters of `mandate_guard` (besides the wallet credential
/// and NFT name every library spender takes).
pub type GuardParams {
  /// Payment key hash of the AI agent's hot key (signs its transactions).
  agent: VerificationKeyHash,
  /// The agent's ed25519 voucher key (32 bytes): every channel it opens must
  /// name it, so only the agent can sign that channel's vouchers.
  voucher_key: ByteArray,
  /// Payment key hash of the human approver who co-signs escalations.
  approver: VerificationKeyHash,
  /// Most lovelace the agent may move alone over any rolling window.
  cap: Int,
  /// Length of one bucket, in ms.
  bucket_ms: Int,
  /// Number of buckets: the window is `buckets * bucket_ms`.
  buckets: Int,
  /// Widest validity range a spend may use, in ms (stops clock games).
  max_range_ms: Int,
  /// POSIX ms after which the agent can no longer spend alone.
  session_expiry: Int,
  /// Script hash of this wallet's `voucher_channel` validator.
  channel_hash: ByteArray,
  /// The only addresses wallet funds may reach (besides channels). A channel
  /// may be opened to the payment key of any of them.
  payees: List<Address>,
  /// A new channel must stay open at least this long after the spend, in ms.
  min_ttl: Int,
  /// ...and at most this long, in ms.
  max_ttl: Int,
}
