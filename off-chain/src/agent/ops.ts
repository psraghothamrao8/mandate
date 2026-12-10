/**
 * What an agent can do with its mandate, as plain async functions: read the
 * state, pay, open a channel, sign vouchers. Used by the MCP server and the
 * scripted demo. A refused transaction is returned as a verdict naming the
 * validator that refused it, so the agent learns its limits instead of crashing.
 */

import { channelDatumToData } from "../datum.js";
import { type Deployment, type LiveState, readLive, scriptsOf } from "../deployment.js";
import { account, type Account, build, DEPLOYMENT, makeProvider, type Provider, readJson, submit } from "../node.js";
import type { MandateScripts } from "../scripts.js";
import { lovelaceIn, openChannelParts, payParts, redeemVoucherParts, spendWindow } from "../tx.js";
import { headroom, windowTotal } from "../velocity.js";
import { signVoucher, type Voucher } from "../voucher.js";

export const ADA = 1_000_000n;
export const fmt = (l: bigint) =>
  `${(Number(l) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;

export interface Outcome {
  ok: boolean;
  txHash?: string;
  refusedBy?: string;
  reason?: string;
}

export class Mandate {
  readonly d: Deployment;
  readonly s: MandateScripts;
  private constructor(
    readonly provider: Provider,
    d: Deployment,
    readonly agent: Account,
    private readonly voucherSeed: string,
  ) {
    this.d = d;
    this.s = scriptsOf(d);
  }

  static async open(): Promise<Mandate> {
    const d = readJson<Deployment>(DEPLOYMENT);
    if (!d) throw new Error("No deployments/preprod.json: run `just -f off-chain/Justfile deploy` first.");
    const provider = makeProvider();
    const agent = await account(provider, "agent", "MNEMONIC_AGENT");
    const seed = (process.env.AGENT_VOUCHER_SEED ?? "").trim();
    if (!/^[0-9a-f]{64}$/i.test(seed)) throw new Error("AGENT_VOUCHER_SEED must be 32 bytes hex");
    return new Mandate(provider, d, agent, seed);
  }

  live(): Promise<LiveState> {
    return readLive(this.provider, this.d, this.s);
  }

  async status() {
    const live = await this.live();
    const cap = BigInt(this.d.config.cap);
    return {
      balance: lovelaceIn(live.wallet),
      usedInWindow: windowTotal(live.guard),
      cap,
      headroom: headroom(live.guard, cap, this.d.config.buckets, this.d.config.bucketMs, Date.now()),
      windowHours: (this.d.config.buckets * this.d.config.bucketMs) / 3_600_000,
      sessionEnds: new Date(this.d.config.sessionExpiry).toISOString(),
      payees: this.d.config.payees,
      channels: live.channels.map((c) => ({
        channelId: c.datum.channelId,
        payee: c.datum.payee,
        left: lovelaceIn(c.utxo),
        claimed: c.datum.claimed,
        closes: new Date(c.datum.timeout).toISOString(),
      })),
    };
  }

  /** Build (which evaluates every validator), sign as the agent, submit. */
  private async send(parts: Parameters<typeof build>[2]): Promise<Outcome> {
    try {
      await build(this.provider, this.agent, parts);
    } catch (err) {
      return refusal(err, this.s);
    }
    try {
      return { ok: true, txHash: await submit(this.provider, this.agent, parts) };
    } catch (err) {
      return refusal(err, this.s);
    }
  }

  async pay(to: string, amount: bigint): Promise<Outcome> {
    const live = await this.live();
    const { parts } = payParts(this.s, {
      walletUtxo: live.wallet,
      settingsUtxo: live.settings,
      guardState: live.guard,
      window: spendWindow(Date.now(), this.s),
      signers: [this.agent.keyHash],
      to,
      amount,
    });
    return this.send(parts);
  }

  async openChannel(payeeKeyHash: string, amount: bigint, hours = 2): Promise<Outcome & { channelId?: string }> {
    const live = await this.live();
    const w = spendWindow(Date.now(), this.s);
    const open = openChannelParts(this.s, {
      walletUtxo: live.wallet,
      settingsUtxo: live.settings,
      guardState: live.guard,
      window: w,
      signers: [this.agent.keyHash],
      payee: payeeKeyHash,
      agentVk: this.d.config.agentVk,
      walletTokenName: this.d.config.walletTokenName,
      amount,
      timeout: w.validUntil + hours * 3_600_000,
    });
    return { ...(await this.send(open.parts)), channelId: open.datum.channelId };
  }

  /** A voucher for `cumulative` lovelace on `channelId`: free, instant, off-chain. */
  voucher(channelId: string, cumulative: bigint): Voucher {
    return signVoucher(this.voucherSeed, this.s.channelHash, channelId, cumulative);
  }
}

/** Settle a voucher on-chain as the payee (the paid API does this). */
export async function settleAsPayee(m: Mandate, payee: Account, voucher: Voucher): Promise<Outcome> {
  const live = await m.live();
  const c = live.channels.find((x) => x.datum.channelId === voucher.channelId);
  if (!c) return { ok: false, reason: "channel not found" };
  const parts = redeemVoucherParts(m.s, { channelUtxo: c.utxo, datum: c.datum, voucher, payeeAddress: payee.address });
  try {
    return { ok: true, txHash: await submit(m.provider, payee, parts) };
  } catch (err) {
    return refusal(err, m.s);
  }
}

export { account, channelDatumToData };

function refusal(err: unknown, s: MandateScripts): Outcome {
  const text = String((err as Error)?.message ?? err);
  const names: Record<string, string> = {
    [s.guardHash]: "mandate_guard",
    [s.channelHash]: "voucher_channel",
    [s.refillHash]: "refill_router",
    [s.feeCapHash]: "fee_cap",
  };
  const hit = Object.keys(names).find((h) => text.includes(h));
  return {
    ok: false,
    refusedBy: hit ? names[hit] : undefined,
    reason: hit ? `the ${names[hit]} validator refused the transaction` : text.split("\n")[0].slice(0, 200),
  };
}
