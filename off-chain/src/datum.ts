/**
 * Off-chain mirrors of the MANDATE on-chain types (on-chain/lib/mandate/types.ak)
 * and their Plutus Data encodings.
 */

import { addressToData } from "@contracts-library/meshjs";
import { type Data, deserializeDatum, mConStr0, mConStr1 } from "@meshsdk/core";

/** `mandate_guard` parameters. Times and durations are POSIX milliseconds. */
export interface GuardParams {
  /** Payment key hash of the agent's hot key. */
  agent: string;
  /** The agent's ed25519 voucher public key (32 bytes hex). */
  voucherKey: string;
  /** Payment key hash of the human approver. */
  approver: string;
  /** Most lovelace the agent may move alone over the rolling window. */
  cap: bigint;
  bucketMs: number;
  buckets: number;
  maxRangeMs: number;
  sessionExpiry: number;
  /** Script hash of the wallet's voucher channel validator. */
  channelHash: string;
  /** Bech32 addresses wallet funds may reach. */
  payees: string[];
  minTtl: number;
  maxTtl: number;
}

export function guardParamsToData(p: GuardParams): Data {
  return mConStr0([
    p.agent,
    p.voucherKey,
    p.approver,
    p.cap,
    p.bucketMs,
    p.buckets,
    p.maxRangeMs,
    p.sessionExpiry,
    p.channelHash,
    p.payees.map(addressToData),
    p.minTtl,
    p.maxTtl,
  ]);
}

/** Rolling-window state stored in the wallet datum under the guard's hash. */
export interface GuardState {
  /** Lovelace outflow per bucket, newest first. */
  ring: bigint[];
  /** Index (`lower bound / bucketMs`) of the newest bucket. */
  head: number;
}

export function guardStateToData(s: GuardState): Data {
  return mConStr0([s.ring, s.head]);
}

/** A voucher channel's datum. */
export interface ChannelDatum {
  /** Payee payment key hash. */
  payee: string;
  /** Agent ed25519 public key, 32 bytes hex. */
  agentVk: string;
  /** Hex asset name of the mandate wallet NFT. */
  walletToken: string;
  channelId: string;
  claimed: bigint;
  timeout: number;
}

export function channelDatumToData(d: ChannelDatum): Data {
  return mConStr0([
    d.payee,
    d.agentVk,
    d.walletToken,
    d.channelId,
    d.claimed,
    d.timeout,
  ]);
}

export function redeemRedeemer(cumulative: bigint, signature: string): Data {
  return mConStr0([cumulative, signature]);
}

export function closeRedeemer(): Data {
  return mConStr1([]);
}

// ------------------------------------------------------------- decoding

type JsonData =
  | { constructor: number | bigint; fields: JsonData[] }
  | { int: number | bigint }
  | { bytes: string }
  | { list: JsonData[] }
  | { map: Array<{ k: JsonData; v: JsonData }> };

function fields(d: JsonData): JsonData[] {
  if (!("fields" in d)) throw new Error("expected a constructor");
  return d.fields;
}
const int = (d: JsonData): bigint => {
  if (!("int" in d)) throw new Error("expected an int");
  return BigInt(d.int);
};
const bytes = (d: JsonData): string => {
  if (!("bytes" in d)) throw new Error("expected bytes");
  return d.bytes;
};

/** Decode a channel datum from its inline datum CBOR. */
export function decodeChannelDatum(cbor: string): ChannelDatum {
  const f = fields(deserializeDatum<JsonData>(cbor));
  return {
    payee: bytes(f[0]),
    agentVk: bytes(f[1]),
    walletToken: bytes(f[2]),
    channelId: bytes(f[3]),
    claimed: int(f[4]),
    timeout: Number(int(f[5])),
  };
}

/** Decode the guard state from a guard entry in a decoded wallet datum. */
export function decodeGuardState(json: JsonData): GuardState {
  const f = fields(json);
  if (!("list" in f[0])) throw new Error("expected a list");
  return { ring: f[0].list.map(int), head: Number(int(f[1])) };
}

/**
 * The guard state stored in a wallet UTxO's inline datum (`WalletDatum`
 * = Constr 0 [spenders map, depositors map]).
 */
export function guardStateInWallet(walletDatumCbor: string, guardHash: string): GuardState {
  const f = fields(deserializeDatum<JsonData>(walletDatumCbor));
  const spenders = f[0];
  if (!("map" in spenders)) throw new Error("expected the spenders map");
  const entry = spenders.map.find((e) => bytes(e.k) === guardHash);
  if (!entry) throw new Error("guard not in wallet datum");
  return decodeGuardState(entry.v);
}
