import { describe, expect, it } from "vitest";

import { advance, headroom, initialState, windowTotal } from "./velocity.js";
import {
  agentPublicKey,
  channelIdOf,
  keyHashOf,
  signVoucher,
  verifyVoucher,
  voucherMessage,
} from "./voucher.js";

// Test-only key: the same fixed seed (0x07 * 32) as on-chain/lib/mandate/fixtures.ak.
const SEED = "07".repeat(32);
const CHANNEL = "cc".repeat(28);
const ID1 = "01".repeat(32);

describe("velocity mirror", () => {
  it("matches the on-chain ring semantics", () => {
    const s1 = advance(initialState(3), 3, 100, 5n);
    const s2 = advance(s1, 3, 102, 7n);
    const s3 = advance(s2, 3, 103, 1n);
    expect(s3.ring).toEqual([1n, 7n, 0n]);
    expect(windowTotal(s3)).toBe(8n);
  });

  it("refuses to rewind", () => {
    expect(() => advance({ ring: [0n, 0n], head: 5 }, 2, 4, 1n)).toThrow();
  });

  it("reports the headroom left in the window", () => {
    const s = advance(initialState(6), 6, 10, 80n);
    expect(headroom(s, 100n, 6, 1000, 10_500)).toBe(20n);
    expect(headroom(s, 100n, 6, 1000, 16_000)).toBe(100n);
  });
});

describe("vouchers", () => {
  it("uses the on-chain test key", () => {
    expect(agentPublicKey(SEED)).toBe(
      "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c",
    );
  });

  it("reproduces the on-chain fixture signature", () => {
    const v = signVoucher(SEED, CHANNEL, ID1, 3_000_000n);
    expect(v.signature).toBe(
      "48340fd5f61695078bf1f5ab5bb40f598e74de3a750992c5a75a0e90804174eb06e1e0c5f96ac130e29c7cbac5919666a421e40740b2d64df40b187368326c0c",
    );
    expect(verifyVoucher(agentPublicKey(SEED), CHANNEL, v)).toBe(true);
  });

  it("rejects a voucher moved to another channel or amount", () => {
    const v = signVoucher(SEED, CHANNEL, ID1, 3_000_000n);
    const vk = agentPublicKey(SEED);
    expect(verifyVoucher(vk, CHANNEL, { ...v, channelId: "02".repeat(32) })).toBe(false);
    expect(verifyVoucher(vk, CHANNEL, { ...v, cumulative: 5_000_000n })).toBe(false);
  });

  it("lays the message out as the validator does", () => {
    const m = Buffer.from(voucherMessage(CHANNEL, ID1, 3_000_000n)).toString("hex");
    expect(m).toBe(
      Buffer.from("MANDATE_V1").toString("hex") + CHANNEL + ID1 + "00000000002dc6c0",
    );
  });

  it("derives the agent key hash", () => {
    expect(keyHashOf(agentPublicKey(SEED))).toHaveLength(56);
  });
});

describe("channel ids", () => {
  it("match blake2b_256(cbor(OutputReference)) on-chain", () => {
    // Values asserted by `channel_id_encoding_*` in on-chain/validators/mandate_guard.ak.
    expect(channelIdOf("00".repeat(32), 0)).toBe(
      "a2e5e227858e84f1a8f9b0c1246e6cbc9336d707d43ba43d0e1cb7c51c45f4c9",
    );
    expect(channelIdOf("ab".repeat(32), 30)).toBe(
      "74ed762688f4876ab5b7ced835204f401b7e43f383237795ba010f64879856a4",
    );
  });
});
