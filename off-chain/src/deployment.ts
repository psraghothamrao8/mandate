/**
 * A MANDATE deployment as a plain JSON record (deployments/preprod.json), and
 * readers that find its live UTxOs through any Mesh fetcher. Shared by the CLI
 * and the dashboard, so both read the chain the same way.
 */

import { deserializeDatum, type IFetcher, type UTxO } from "@meshsdk/core";

import { type ChannelDatum, decodeChannelDatum, type GuardState, guardStateInWallet } from "./datum.js";
import { type MandateConfig, type MandateScripts, mandateScripts, REF_KEYS, type RefKey } from "./scripts.js";

export interface Deployment {
  network: "preprod";
  createdAt: string;
  config: {
    walletSeed: { txHash: string; outputIndex: number };
    settingsPolicy: string;
    walletTokenName: string;
    owner: string;
    agent: string;
    agentVk: string;
    approver: string;
    cap: string;
    bucketMs: number;
    buckets: number;
    maxRangeMs: number;
    sessionExpiry: number;
    payees: string[];
    minTtl: number;
    maxTtl: number;
    maxFee: number;
  };
  roles: { owner: string; agent: string; approver: string; payee: string };
  settings: { address: string; unit: string };
  budget: { total: string; startTime: number; endTime: number; recoveryTime: number };
  scripts: Record<string, string>;
  txs: Record<string, string>;
  /** Published reference scripts, as `txHash#index`. */
  refs?: Partial<Record<RefKey, string>>;
}

/** Attach the deployment's published reference scripts to `s`. */
export async function loadRefs(fetcher: IFetcher, d: Deployment, s: MandateScripts): Promise<MandateScripts> {
  if (!d.refs || s.refs) return s;
  const refs: Partial<Record<RefKey, UTxO>> = {};
  for (const key of REF_KEYS) {
    const at = d.refs[key];
    if (!at) continue;
    const [txHash, index] = at.split("#");
    const utxo = (await fetcher.fetchUTxOs(txHash)).find((u) => u.input.outputIndex === Number(index));
    if (utxo) refs[key] = utxo;
  }
  s.refs = refs;
  return s;
}

export function configOf(d: Deployment): MandateConfig {
  return { ...d.config, cap: BigInt(d.config.cap), networkId: 0 };
}

export function scriptsOf(d: Deployment): MandateScripts {
  return mandateScripts(configOf(d));
}

/** The addresses and hashes worth publishing (README, dashboard). */
export function publicScripts(s: MandateScripts): Record<string, string> {
  return {
    walletAddress: s.walletAddress,
    walletPolicyId: s.walletHash,
    walletUnit: s.walletUnit,
    guardHash: s.guardHash,
    feeCapHash: s.feeCapHash,
    assetGuardHash: s.assetGuardHash,
    channelAddress: s.channelAddress,
    channelHash: s.channelHash,
    refillRouterHash: s.refillHash,
    vestingAddress: s.vestingAddress,
    vestingHash: s.vestingHash,
  };
}

export interface LiveState {
  wallet: UTxO;
  guard: GuardState;
  settings: UTxO;
  channels: Array<{ utxo: UTxO; datum: ChannelDatum }>;
  budget: UTxO | null;
}

export async function readLive(fetcher: IFetcher, d: Deployment, s: MandateScripts): Promise<LiveState> {
  await loadRefs(fetcher, d, s);
  const [walletUtxos, settingsUtxos, channelUtxos, vestingUtxos] = await Promise.all([
    fetcher.fetchAddressUTxOs(s.walletAddress, s.walletUnit),
    fetcher.fetchAddressUTxOs(d.settings.address, d.settings.unit),
    fetcher.fetchAddressUTxOs(s.channelAddress),
    fetcher.fetchAddressUTxOs(s.vestingAddress),
  ]);
  const wallet = walletUtxos.find((u) => u.output.amount.some((a) => a.unit === s.walletUnit));
  const settings = settingsUtxos.find((u) => u.output.amount.some((a) => a.unit === d.settings.unit));
  if (!wallet || !settings) throw new Error("mandate wallet or its settings not found on-chain");
  const channels = channelUtxos.flatMap((utxo) => {
    try {
      return utxo.output.plutusData ? [{ utxo, datum: decodeChannelDatum(utxo.output.plutusData) }] : [];
    } catch {
      return [];
    }
  });
  const budget = vestingUtxos.find((u) => isOurBudget(u, s.refillHash)) ?? null;
  return {
    wallet,
    guard: guardStateInWallet(wallet.output.plutusData ?? "", s.guardHash),
    settings,
    channels,
    budget,
  };
}

/** A vesting UTxO whose beneficiary is this deployment's refill router. */
function isOurBudget(u: UTxO, refillHash: string): boolean {
  if (!u.output.plutusData) return false;
  try {
    const json = deserializeDatum<{ fields: Array<{ fields: Array<{ bytes: string }> }> }>(
      u.output.plutusData,
    );
    return json.fields[0].fields[0].bytes === refillHash;
  } catch {
    return false;
  }
}
