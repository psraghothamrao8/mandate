/**
 * Node-only helpers for the CLI: environment, a preprod provider, test
 * accounts, building and submitting, and the deployment record. Browsers use
 * the package root instead.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  deserializeAddress,
  KoiosProvider,
  MeshWallet,
  type PartsInput,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(here, "..", "..");

export function loadEnv(): void {
  for (const path of [resolve(ROOT, ".env"), resolve(here, "..", ".env.local")]) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
}

export type Provider = BlockfrostProvider | KoiosProvider;

/**
 * A preprod provider: Blockfrost when BLOCKFROST_PROJECT_ID is set, otherwise
 * Koios (KOIOS_TOKEN optional; the public tier works without one).
 */
export function makeProvider(): Provider {
  const network = process.env.CARDANO_NETWORK ?? "preprod";
  if (network !== "preprod") throw new Error(`CARDANO_NETWORK must be preprod (got ${network})`);
  const bf = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (bf) return new BlockfrostProvider(bf);
  const token = (process.env.KOIOS_TOKEN ?? "").trim();
  return token
    ? new KoiosProvider("preprod", token)
    : // No token: Mesh only sends the Authorization header when one is given.
      new KoiosProvider("preprod", undefined as unknown as string);
}

export interface Account {
  role: string;
  wallet: MeshWallet;
  address: string;
  keyHash: string;
}

export async function account(provider: Provider, role: string, envKey: string): Promise<Account> {
  const words = (process.env[envKey] ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length < 12) throw new Error(`${envKey} is not set (see off-chain/.env.example)`);
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { role, wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Build `parts` paid by `payer`, sign by it and the co-signers, submit, wait. */
export async function submit(
  provider: Provider,
  payer: Account,
  parts: PartsInput,
  cosigners: Account[] = [],
): Promise<string> {
  const tx = await build(provider, payer, parts);
  let signed = await payer.wallet.signTx(tx, true);
  for (const c of cosigners) signed = await c.wallet.signTx(signed, true);
  const hash = await payer.wallet.submitTx(signed);
  await waitForTx(provider, hash);
  return hash;
}

export async function build(provider: Provider, payer: Account, parts: PartsInput): Promise<string> {
  const builder = new TxBuilder({ network: "preprod", provider });
  const { tx } = await builder.build(parts, {
    payer: { changeAddress: payer.address, utxos: await payer.wallet.getUtxos() },
  });
  return tx;
}

export async function waitForTx(provider: Provider, hash: string, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(hash)).length > 0) return;
    } catch {
      // not indexed yet
    }
    await sleep(5_000);
  }
  throw new Error(`tx ${hash} not seen within ${timeoutMs / 1000}s`);
}

/** The output of `hash` at `address` (optionally holding `unit`). */
export async function outputAt(provider: Provider, hash: string, address: string, unit?: string): Promise<UTxO> {
  const outs = await provider.fetchUTxOs(hash);
  const found = outs.find(
    (u) => u.output.address === address && (!unit || u.output.amount.some((a) => a.unit === unit)),
  );
  if (!found) throw new Error(`no output at ${address} in ${hash}`);
  return found;
}

// ------------------------------------------------------- deployment record

export const DEPLOYMENT = resolve(ROOT, "deployments", "preprod.json");

export function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : null;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n",
  );
}
