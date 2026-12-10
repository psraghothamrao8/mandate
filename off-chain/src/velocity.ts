/**
 * Off-chain mirror of on-chain/lib/mandate/velocity.ak. The wallet's next
 * datum must carry exactly the state the guard computes, so the builder
 * computes it the same way.
 */

import type { GuardState } from "./datum.js";

export function initialState(buckets: number): GuardState {
  return { ring: Array.from({ length: buckets }, () => 0n), head: 0 };
}

/** Advance to `bucket` and charge `outflow` to it. */
export function advance(
  state: GuardState,
  buckets: number,
  bucket: number,
  outflow: bigint,
): GuardState {
  if (bucket < state.head) {
    throw new Error(`bucket ${bucket} is older than the newest (${state.head})`);
  }
  const shift = Math.min(bucket - state.head, buckets);
  const shifted = [
    ...Array.from({ length: shift }, () => 0n),
    ...state.ring.slice(0, buckets - shift),
  ];
  shifted[0] += outflow;
  return { ring: shifted, head: bucket };
}

export function windowTotal(state: GuardState): bigint {
  return state.ring.reduce((a, b) => a + b, 0n);
}

/**
 * What the agent may still spend alone right now: the cap minus everything
 * still inside the window as seen from `nowMs`.
 */
export function headroom(
  state: GuardState,
  cap: bigint,
  buckets: number,
  bucketMs: number,
  nowMs: number,
): bigint {
  const bucket = Math.max(Math.floor(nowMs / bucketMs), state.head);
  const left = cap - windowTotal(advance(state, buckets, bucket, 0n));
  return left > 0n ? left : 0n;
}
