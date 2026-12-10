//// Rolling-window velocity accounting for `mandate_guard`.
////
//// The library's `lovelace_spending_period_limit` caps spend per fixed period.
//// A fixed period can be crossed: spend the full cap at 23:59 and again at
//// 00:01. MANDATE keeps a ring of `buckets` buckets instead, so the cap holds
//// over any window of `buckets * bucket_ms`, wherever it starts.

use aiken/collection/list
use aiken/fuzz
use mandate/types.{GuardState}

/// A fresh state: `buckets` empty buckets, no spend recorded yet.
pub fn initial(buckets: Int) -> GuardState {
  GuardState { ring: list.repeat(0, buckets), head: 0 }
}

/// Whether `state` is a valid initial state for a ring of `buckets` buckets.
pub fn initial_valid(state: GuardState, buckets: Int) -> Bool {
  state == initial(buckets)
}

/// Advance the ring to `bucket` (dropping buckets that fell out of the window)
/// and charge `outflow` to it. Fails if `bucket` is older than the newest
/// recorded bucket: history cannot be rewritten.
pub fn advance(
  state: GuardState,
  buckets: Int,
  bucket: Int,
  outflow: Int,
) -> GuardState {
  expect bucket >= state.head
  let gap = bucket - state.head
  let shift =
    if gap >= buckets {
      buckets
    } else {
      gap
    }
  let shifted = list.concat(list.repeat(0, shift), list.take(state.ring, buckets - shift))
  expect [newest, ..older] = shifted
  GuardState { ring: [newest + outflow, ..older], head: bucket }
}

/// Total outflow recorded in the window.
pub fn window_total(state: GuardState) -> Int {
  list.foldl(state.ring, 0, fn(x, acc) { x + acc })
}

// ----------------------------------------------------------------- tests

test initial_has_k_zero_buckets() {
  initial(4) == GuardState { ring: [0, 0, 0, 0], head: 0 }
}

test same_bucket_accumulates() {
  let s1 = advance(initial(3), 3, 100, 5)
  let s2 = advance(s1, 3, 100, 7)
  s2 == GuardState { ring: [12, 0, 0], head: 100 } && window_total(s2) == 12
}

test next_bucket_keeps_history_in_window() {
  let s1 = advance(initial(3), 3, 100, 5)
  let s2 = advance(s1, 3, 101, 7)
  s2.ring == [7, 5, 0] && window_total(s2) == 12
}

test old_buckets_fall_out_of_window() {
  let s1 = advance(initial(3), 3, 100, 5)
  let s2 = advance(s1, 3, 102, 7)
  let s3 = advance(s2, 3, 103, 1)
  s3.ring == [1, 7, 0] && window_total(s3) == 8
}

test long_gap_clears_window() {
  let s1 = advance(initial(3), 3, 100, 5)
  let s2 = advance(s1, 3, 500, 2)
  s2.ring == [2, 0, 0]
}

test rewinding_the_clock_fails() fail {
  let s1 = advance(initial(3), 3, 100, 5)
  advance(s1, 3, 99, 1).head == 99
}

/// Whatever the bucket sequence, the ring never changes length and the window
/// total never exceeds the sum of everything charged.
test ring_length_is_invariant(
  steps via fuzz_steps(),
) {
  let (final, charged) =
    list.foldl(
      steps,
      (initial(4), 0),
      fn(step, acc) {
        let (state, total) = acc
        let (gap, amount) = step
        (advance(state, 4, state.head + gap, amount), total + amount)
      },
    )
  list.length(final.ring) == 4 && window_total(final) <= charged
}

fn fuzz_steps() -> Fuzzer<List<(Int, Int)>> {
  fuzz.list_between(fuzz.both(fuzz.int_between(0, 6), fuzz.int_between(0, 1_000)), 1, 12)
}
