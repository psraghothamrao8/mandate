/**
 * Vouchers: the agent's off-chain promises to pay a channel's payee.
 *
 * A voucher is an ed25519 signature by the agent over
 * `"MANDATE_V1" || channel script hash || channel_id || cumulative` (cumulative
 * lovelace as 8 bytes big endian), exactly as `voucher_channel` rebuilds it.
 * Signing costs nothing and needs no network: an agent can pay per API call
 * at machine speed, and the payee settles on-chain whenever it likes.
 */

import { ed25519 } from "@noble/curves/ed25519";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

export const VOUCHER_DOMAIN = "MANDATE_V1";

function u64(n: bigint): Uint8Array {
  if (n < 0n || n >= 1n << 64n) throw new Error("cumulative out of range");
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, n);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

export function voucherMessage(
  channelHash: string,
  channelId: string,
  cumulative: bigint,
): Uint8Array {
  return concat(
    utf8ToBytes(VOUCHER_DOMAIN),
    hexToBytes(channelHash),
    hexToBytes(channelId),
    u64(cumulative),
  );
}

export interface Voucher {
  channelId: string;
  cumulative: bigint;
  signature: string;
}

/** An agent's voucher key: a 32-byte ed25519 seed (hex). */
export function agentPublicKey(seedHex: string): string {
  return bytesToHex(ed25519.getPublicKey(hexToBytes(seedHex)));
}

export function newAgentSeed(): string {
  return bytesToHex(ed25519.utils.randomPrivateKey());
}

/** Payment key hash of an ed25519 public key (blake2b-224). */
export function keyHashOf(publicKeyHex: string): string {
  return bytesToHex(blake2b(hexToBytes(publicKeyHex), { dkLen: 28 }));
}

export function signVoucher(
  seedHex: string,
  channelHash: string,
  channelId: string,
  cumulative: bigint,
): Voucher {
  const sig = ed25519.sign(
    voucherMessage(channelHash, channelId, cumulative),
    hexToBytes(seedHex),
  );
  return { channelId, cumulative, signature: bytesToHex(sig) };
}

export function verifyVoucher(
  agentVk: string,
  channelHash: string,
  v: Voucher,
): boolean {
  try {
    return ed25519.verify(
      hexToBytes(v.signature),
      voucherMessage(channelHash, v.channelId, v.cumulative),
      hexToBytes(agentVk),
    );
  } catch {
    return false;
  }
}

/**
 * `blake2b_256(cbor(OutputReference))`, as `mandate_guard` derives a channel id
 * from the wallet input the opening spend consumes. Plutus Data CBOR:
 * `Constr 0 [bytes(txHash), int(index)]` = tag 121, indefinite list.
 */
export function channelIdOf(txHash: string, outputIndex: number): string {
  const cbor = concat(
    new Uint8Array([0xd8, 0x79, 0x9f, 0x58, 0x20]),
    hexToBytes(txHash),
    cborUint(outputIndex),
    new Uint8Array([0xff]),
  );
  return bytesToHex(blake2b(cbor, { dkLen: 32 }));
}

function cborUint(n: number): Uint8Array {
  if (n < 24) return new Uint8Array([n]);
  if (n < 256) return new Uint8Array([0x18, n]);
  if (n < 65536) return new Uint8Array([0x19, n >> 8, n & 0xff]);
  throw new Error("output index too large");
}
