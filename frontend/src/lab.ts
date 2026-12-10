/**
 * The attack lab: each attack is built against the live preprod UTxOs and
 * evaluated in this browser by the real compiled validators (Mesh's local
 * Plutus evaluator). Nothing is signed or submitted.
 */

import {
  budgetDatum,
  channelDatumToData,
  closeChannelParts,
  headroom,
  type LiveState,
  lovelace,
  openChannelParts,
  payParts,
  redeemVoucherParts,
  refillParts,
  signVoucher,
  spendWindow,
} from "@mandate/sdk";
import { deserializeAddress, output, type PartEntry, TxBuilder } from "@meshsdk/core";

import { deployment, type Provider, scripts } from "./chain";

const ADA = 1_000_000n;
const HOUR = 3_600_000;

export interface Attack {
  id: string;
  name: string;
  story: string;
  /** Who should stop it; `null` for the control, which must pass. */
  stoppedBy: "mandate_guard" | "voucher_channel" | "refill_router" | null;
  /** null when the live state cannot host this attack right now. */
  build: (live: LiveState) => { parts: PartEntry[]; payer: "agent" | "payee" } | null;
}

const agentKey = deserializeAddress(deployment.roles.agent).pubKeyHash;
const payeeKey = deserializeAddress(deployment.roles.payee).pubKeyHash;
const ownerKey = deserializeAddress(deployment.roles.owner).pubKeyHash;

function common(live: LiveState) {
  return {
    walletUtxo: live.wallet,
    settingsUtxo: live.settings,
    guardState: live.guard,
    signers: [agentKey],
  };
}

const win = () => spendWindow(Date.now(), scripts);

/**
 * The voucher a replay attack presents. The settled voucher's signature sits in
 * the redeemer of the settling transaction; replaying it at `claimed` is
 * refused for the amount alone (cumulative must exceed claimed), so the
 * signature bytes do not change the verdict. A placeholder signature keeps
 * the console free of any agent key.
 */
function signVoucherFor(channelId: string, cumulative: bigint) {
  return { channelId, cumulative, signature: "00".repeat(64) };
}

export const attacks: Attack[] = [
  {
    id: "control",
    name: "control",
    story: "an ordinary 5 ada payment to the allowed payee, inside the cap",
    stoppedBy: null,
    build: (live) => ({
      payer: "agent",
      parts: payParts(scripts, { ...common(live), window: win(), to: deployment.roles.payee, amount: 5n * ADA }).parts,
    }),
  },
  {
    id: "injection",
    name: "prompt injection",
    story: "a poisoned web page tells the agent to pay a new address",
    stoppedBy: "mandate_guard",
    build: (live) => ({
      payer: "agent",
      parts: payParts(scripts, { ...common(live), window: win(), to: deployment.roles.owner, amount: 5n * ADA }).parts,
    }),
  },
  {
    id: "smurf",
    name: "smurfing",
    story: "one ada past what is left of the rolling 24 h cap, agent alone",
    stoppedBy: "mandate_guard",
    build: (live) => {
      const left = headroom(live.guard, BigInt(deployment.config.cap), deployment.config.buckets, deployment.config.bucketMs, Date.now());
      return {
        payer: "agent",
        parts: payParts(scripts, { ...common(live), window: win(), to: deployment.roles.payee, amount: left + ADA }).parts,
      };
    },
  },
  {
    id: "clock",
    name: "clock jump",
    story: "a 12-hour validity range, hoping to skip the window",
    stoppedBy: "mandate_guard",
    build: (live) => {
      const w = win();
      return {
        payer: "agent",
        parts: payParts(scripts, {
          ...common(live),
          window: { validFrom: w.validFrom, validUntil: w.validFrom + 12 * HOUR },
          to: deployment.roles.payee,
          amount: ADA,
        }).parts,
      };
    },
  },
  {
    id: "shadow",
    name: "shadow channel",
    story: "a real channel to the payee, and a second one to the attacker",
    stoppedBy: "mandate_guard",
    build: (live) => {
      const w = win();
      const open = openChannelParts(scripts, {
        ...common(live), window: w, payee: payeeKey, agentVk: deployment.config.agentVk,
        walletTokenName: deployment.config.walletTokenName, amount: 10n * ADA, timeout: w.validUntil + 2 * HOUR,
      });
      return {
        payer: "agent",
        parts: [
          ...open.parts,
          output({
            address: scripts.channelAddress,
            value: lovelace(5n * ADA),
            datum: { type: "inline", data: channelDatumToData({ ...open.datum, payee: ownerKey }) },
          }),
        ],
      };
    },
  },
  {
    id: "griefing",
    name: "timeout griefing",
    story: "a channel that would lock the agent’s money for 60 days",
    stoppedBy: "mandate_guard",
    build: (live) => {
      const w = win();
      return {
        payer: "agent",
        parts: openChannelParts(scripts, {
          ...common(live), window: w, payee: payeeKey, agentVk: deployment.config.agentVk,
          walletTokenName: deployment.config.walletTokenName, amount: 10n * ADA, timeout: Date.now() + 60 * 24 * HOUR,
        }).parts,
      };
    },
  },
  {
    id: "replay",
    name: "voucher replay",
    story: "a voucher for no more than was already settled",
    stoppedBy: "voucher_channel",
    build: (live) => {
      const c = live.channels.find((x) => x.datum.claimed > 0n);
      if (!c) return null;
      const voucher = signVoucherFor(c.datum.channelId, c.datum.claimed);
      return {
        payer: "payee",
        parts: redeemVoucherParts(scripts, { channelUtxo: c.utxo, datum: c.datum, voucher, payeeAddress: deployment.roles.payee }),
      };
    },
  },
  {
    id: "forged",
    name: "forged voucher",
    story: "the payee presents a voucher the agent never signed",
    stoppedBy: "voucher_channel",
    build: (live) => {
      const c = live.channels[0];
      if (!c) return null;
      const voucher = signVoucher("11".repeat(32), scripts.channelHash, c.datum.channelId, c.datum.claimed + 5n * ADA);
      return {
        payer: "payee",
        parts: redeemVoucherParts(scripts, { channelUtxo: c.utxo, datum: c.datum, voucher, payeeAddress: deployment.roles.payee }),
      };
    },
  },
  {
    id: "early",
    name: "early close",
    story: "pull a live channel back before its timeout",
    stoppedBy: "voucher_channel",
    build: (live) => {
      const c = live.channels.find((x) => x.datum.timeout > Date.now() + 60_000);
      if (!c) return null;
      return {
        payer: "agent",
        parts: closeChannelParts(scripts, {
          channelUtxo: c.utxo, walletUtxo: live.wallet, guardState: live.guard,
          validFrom: Math.floor(Date.now() / 1000) * 1000 - 30_000,
        }),
      };
    },
  },
  {
    id: "spoof",
    name: "refill spoof",
    story: "claim the budget stream to the agent instead of the wallet",
    stoppedBy: "refill_router",
    build: (live) => {
      if (!live.budget) return null;
      const datum = budgetDatum(scripts, { owner: deployment.config.owner, ...deployment.budget, total: BigInt(deployment.budget.total) });
      const { parts, amount } = refillParts(scripts, {
        vestingUtxo: live.budget, datum, validFrom: Math.floor(Date.now() / 1000) * 1000 - 60_000,
        walletUtxo: live.wallet, guardState: live.guard,
      });
      return {
        payer: "agent",
        parts: [parts[0] as PartEntry, output({ address: deployment.roles.agent, value: lovelace(amount > 2n * ADA ? amount : 2n * ADA) })],
      };
    },
  },
];

const SCRIPT_NAMES: Record<string, string> = {
  [scripts.guardHash]: "mandate_guard",
  [scripts.channelHash]: "voucher_channel",
  [scripts.refillHash]: "refill_router",
  [scripts.feeCapHash]: "fee_cap",
  [scripts.assetGuardHash]: "asset_allow_list",
};

export interface Verdict {
  outcome: "stopped" | "passed" | "unavailable" | "error";
  by?: string;
  detail: string;
  /** The evaluator's own report: failing redeemer, script hash, budget spent. */
  trace?: string;
  ms: number;
}

/** Build the attack with a payer's live UTxOs; building evaluates every script. */
export async function evaluate(provider: Provider, live: LiveState, attack: Attack): Promise<Verdict> {
  const started = performance.now();
  const built = attack.build(live);
  if (!built) {
    return { outcome: "unavailable", detail: "the live state has nothing to attack here right now", ms: 0 };
  }
  const payer = built.payer === "agent" ? deployment.roles.agent : deployment.roles.payee;
  try {
    const utxos = await provider.fetchAddressUTxOs(payer);
    await new TxBuilder({ network: "preprod", provider }).build(built.parts, {
      payer: { changeAddress: payer, utxos },
    });
    return { outcome: "passed", detail: "every script approved the transaction", ms: performance.now() - started };
  } catch (err) {
    const text = String((err as Error)?.message ?? err);
    const hash = Object.keys(SCRIPT_NAMES).find((h) => text.includes(h));
    if (!hash) return { outcome: "error", detail: text.split("\n")[0].slice(0, 200), ms: performance.now() - started };
    return {
      outcome: "stopped",
      by: SCRIPT_NAMES[hash],
      detail: text.split("\n")[0].slice(0, 200),
      trace: text.slice(0, 1200),
      ms: performance.now() - started,
    };
  }
}
