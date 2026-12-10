import {
  type Deployment,
  type LiveState,
  type MandateScripts,
  lovelaceIn,
  readLive,
  scriptsOf,
} from "@mandate/sdk";
import { BlockfrostProvider, KoiosProvider, type UTxO } from "@meshsdk/core";

import deploymentJson from "../../deployments/preprod.json";
import evidenceJson from "../../deployments/preprod-evidence.json";

export const deployment = deploymentJson as unknown as Deployment;
export const scripts: MandateScripts = scriptsOf(deployment);

export interface Evidence {
  attack: string;
  expected: string;
  outcome: "rejected" | "accepted";
  rejectedBy?: string;
  detail: string;
  evaluatedAt: string;
}
export const recordedEvidence = (evidenceJson as { results: Evidence[] }).results;

export type Provider = BlockfrostProvider | KoiosProvider;

export interface ProviderChoice {
  kind: "koios" | "blockfrost";
  key: string;
}

const STORE = "mandate.provider";

export function savedChoice(): ProviderChoice {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw) return JSON.parse(raw) as ProviderChoice;
  } catch {
    // fall through to the environment
  }
  const bf = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  if (bf) return { kind: "blockfrost", key: bf };
  return { kind: "koios", key: (import.meta.env.VITE_KOIOS_TOKEN ?? "").trim() };
}

export function saveChoice(c: ProviderChoice): void {
  localStorage.setItem(STORE, JSON.stringify(c));
}

export function makeProvider(c: ProviderChoice): Provider {
  if (c.kind === "blockfrost") {
    if (!c.key) throw new Error("A Blockfrost preprod project id is needed.");
    return new BlockfrostProvider(c.key);
  }
  // Koios is reached through the console's own server (/koios): its public API
  // does not send CORS headers on responses. The relay drops an empty token.
  // (The URL form of the constructor is not in Mesh's typings.)
  const Koios = KoiosProvider as unknown as new (baseUrl: string, token?: string) => KoiosProvider;
  return new Koios(`${window.location.origin}/koios`, c.key || undefined);
}

export async function readState(p: Provider): Promise<LiveState> {
  return readLive(p, deployment, scripts);
}

// ------------------------------------------------------------ the ledger

export interface TapeEntry {
  hash: string;
  time: number;
  kind: "paid" | "channel opened" | "refilled" | "settled" | "closed" | "funded" | "created" | "moved";
  amount: bigint | null;
  walletAfter: bigint | null;
}

const lovelaceAt = (outs: UTxO[], address: string) =>
  outs.filter((u) => u.output.address === address).reduce((n, u) => n + lovelaceIn(u), 0n);

/** Recent transaction hashes at `address`, newest first, with block times. */
async function addressTxs(c: ProviderChoice, address: string): Promise<Array<{ hash: string; time: number }>> {
  if (c.kind === "blockfrost") {
    const res = await fetch(
      `https://cardano-preprod.blockfrost.io/api/v0/addresses/${address}/transactions?order=desc&count=20`,
      { headers: { project_id: c.key } },
    );
    if (!res.ok) throw new Error(`blockfrost: HTTP ${res.status}`);
    const rows = (await res.json()) as Array<{ tx_hash: string; block_time: number }>;
    return rows.map((r) => ({ hash: r.tx_hash, time: r.block_time * 1000 }));
  }
  const res = await fetch(`${window.location.origin}/koios/address_txs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(c.key ? { Authorization: `Bearer ${c.key}` } : {}) },
    body: JSON.stringify({ _addresses: [address] }),
  });
  if (!res.ok) throw new Error(`koios: HTTP ${res.status}`);
  const rows = (await res.json()) as Array<{ tx_hash: string; block_time: number }>;
  return rows
    .map((r) => ({ hash: r.tx_hash, time: r.block_time * 1000 }))
    .sort((a, b) => b.time - a.time);
}

/**
 * The wallet's recent history, read from each transaction's outputs: what it
 * paid, what it opened, and the wallet balance it left behind.
 */
export async function readTape(p: Provider, c: ProviderChoice, limit = 9): Promise<TapeEntry[]> {
  const recent = (await addressTxs(c, scripts.walletAddress)).slice(0, limit);
  const known = Object.fromEntries(Object.entries(deployment.txs).map(([k, v]) => [v, k]));
  const payee = deployment.roles.payee;
  return Promise.all(
    recent.map(async ({ hash, time }): Promise<TapeEntry> => {
      const outs = await p.fetchUTxOs(hash);
      const wallet = outs.find((u) => u.output.amount.some((a) => a.unit === scripts.walletUnit));
      const walletAfter = wallet ? lovelaceIn(wallet) : null;
      const toPayee = lovelaceAt(outs, payee);
      const toChannel = lovelaceAt(outs, scripts.channelAddress);
      const base = { hash, time, walletAfter };
      if (known[hash] === "mandate") return { ...base, kind: "created", amount: null };
      if (known[hash] === "fund") return { ...base, kind: "funded", amount: null };
      if (toChannel > 0n && walletAfter !== null) return { ...base, kind: "channel opened", amount: toChannel };
      if (toPayee > 0n && walletAfter !== null) return { ...base, kind: "paid", amount: toPayee };
      if (lovelaceAt(outs, scripts.vestingAddress) > 0n) return { ...base, kind: "refilled", amount: null };
      if (walletAfter === null) return { ...base, kind: "moved", amount: null };
      return { ...base, kind: "closed", amount: null };
    }),
  );
}

export const ada = (l: bigint | number, digits = 2): string =>
  (Number(l) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits });

export const short = (h: string, n = 6): string => `${h.slice(0, n)}…${h.slice(-4)}`;

export const explorer = (hash: string): string => `https://preprod.cardanoscan.io/transaction/${hash}`;
