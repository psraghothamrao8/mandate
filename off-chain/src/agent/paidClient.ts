/**
 * The agent side of a voucher-paid API: on HTTP 402 it reads the price and
 * the payee, signs the next voucher on its channel to that payee, and retries.
 * Signing is local and free; nothing touches the chain per call.
 */

import type { Mandate } from "./ops.js";

interface Terms {
  price: string;
  payee: string;
  channelHash: string;
  lastAccepted?: string;
}

export interface PaidResult {
  status: number;
  body: unknown;
  paid?: { channelId: string; cumulative: bigint };
}

/** Last cumulative this process signed per channel. */
const signed = new Map<string, bigint>();

export async function paidFetch(m: Mandate, url: string): Promise<PaidResult> {
  const first = await fetch(url);
  if (first.status !== 402) return { status: first.status, body: await first.json().catch(() => null) };
  const terms = (await first.json()) as Terms;
  if (terms.channelHash !== m.s.channelHash) {
    return { status: 402, body: { error: "this API takes vouchers for another channel script", terms } };
  }
  const live = await m.live();
  const channel = live.channels.find((c) => c.datum.payee === terms.payee);
  if (!channel) return { status: 402, body: { error: "no open channel to this payee: open one first", terms } };
  const id = channel.datum.channelId;
  const base = [signed.get(id) ?? 0n, channel.datum.claimed, BigInt(terms.lastAccepted ?? "0")].reduce((a, b) => (a > b ? a : b));
  const cumulative = base + BigInt(terms.price);
  const v = m.voucher(id, cumulative);
  const res = await fetch(url, { headers: { "x-mandate-voucher": `${v.channelId}.${v.cumulative}.${v.signature}` } });
  const body = await res.json().catch(() => null);
  if (res.ok) signed.set(id, cumulative);
  return { status: res.status, body, paid: res.ok ? { channelId: id, cumulative } : undefined };
}
