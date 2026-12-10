/**
 * Every script of one MANDATE deployment, derived from its configuration.
 *
 * Library scripts (contracts-library): the smart wallet (the mandate's vault),
 * its Settings instance (the M-of-N signer set), the `fee_cap` spender and the
 * linear vesting contract (the working-capital stream).
 * MANDATE scripts (this repo): `mandate_guard` (spender), `voucher_channel`
 * and `refill_router` (the vesting beneficiary).
 */

import {
  assetAllowListScript,
  credentialToData,
  feeCapScript,
  SETTINGS_TOKEN_NAME,
  smartWalletScript,
  smartWalletScriptAddress,
  vestingScript,
  vestingScriptAddress,
  type WalletDatum,
} from "@contracts-library/meshjs";
import {
  applyParamsToScript,
  type PlutusScript,
  resolveScriptHash,
  serializePlutusScript,
  type TxInput,
  type UTxO,
} from "@meshsdk/core";

import { compiledCode } from "./blueprint.js";
import { type GuardParams, guardParamsToData, guardStateToData } from "./datum.js";
import { initialState } from "./velocity.js";

export interface MandateConfig {
  /** UTxO the owner spends to mint the wallet NFT (one-shot). */
  walletSeed: TxInput;
  /** Policy id of the Settings instance holding the wallet's signer set. */
  settingsPolicy: string;
  /** Hex asset name of the wallet NFT. */
  walletTokenName: string;
  /** Owner (wallet admin) payment key hash: creates, reconfigures, closes. */
  owner: string;
  /** Agent payment key hash. */
  agent: string;
  /** Agent ed25519 voucher public key (32 bytes hex). */
  agentVk: string;
  /** Approver payment key hash. */
  approver: string;
  cap: bigint;
  bucketMs: number;
  buckets: number;
  maxRangeMs: number;
  sessionExpiry: number;
  payees: string[];
  minTtl: number;
  maxTtl: number;
  /** Largest fee a wallet spend may pay (library `fee_cap`), lovelace. */
  maxFee: number;
  networkId: 0 | 1;
}

export interface MandateScripts {
  wallet: PlutusScript;
  walletHash: string;
  walletAddress: string;
  walletUnit: string;
  channel: PlutusScript;
  channelHash: string;
  channelAddress: string;
  guard: PlutusScript;
  guardHash: string;
  guardParams: GuardParams;
  feeCap: PlutusScript;
  feeCapHash: string;
  /** Library `asset_allow_list` with an empty list: no native asset may leave. */
  assetGuard: PlutusScript;
  assetGuardHash: string;
  refill: PlutusScript;
  refillHash: string;
  vesting: PlutusScript;
  vestingHash: string;
  vestingAddress: string;
  /** The spender scripts every wallet spend invokes, in datum order. */
  spenders: PlutusScript[];
  /**
   * Published reference scripts, when the deployment has them: transactions
   * then point at these UTxOs instead of carrying the scripts inline.
   */
  refs?: Partial<Record<RefKey, UTxO>>;
}

export type RefKey = "wallet" | "guard" | "feeCap" | "assetGuard" | "channel";
export const REF_KEYS: RefKey[] = ["wallet", "guard", "feeCap", "assetGuard", "channel"];

/** A script as a part takes it: its reference UTxO if published, else inline. */
export function scriptSource(s: MandateScripts, key: RefKey): PlutusScript | { reference: UTxO; version: "V3" } {
  const ref = s.refs?.[key];
  return ref ? { reference: ref, version: "V3" } : s[key];
}

/** The script behind a spender hash, as a part takes it. */
export function spenderSources(s: MandateScripts) {
  return (["guard", "feeCap", "assetGuard"] as const).map((k) => scriptSource(s, k));
}

const hash = (s: PlutusScript) => resolveScriptHash(s.code, s.version);

export function mandateScripts(cfg: MandateConfig): MandateScripts {
  const wallet = smartWalletScript({
    seedUtxo: cfg.walletSeed,
    settingsPolicy: cfg.settingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: cfg.walletTokenName,
    admin: { kind: "key", hash: cfg.owner },
  });
  const walletHash = hash(wallet);
  const walletCredential = credentialToData({ kind: "script", hash: walletHash });

  const channel: PlutusScript = {
    code: applyParamsToScript(compiledCode("voucher_channel"), [walletHash], "Mesh"),
    version: "V3",
  };
  const channelHash = hash(channel);

  const guardParams: GuardParams = {
    agent: cfg.agent,
    voucherKey: cfg.agentVk,
    approver: cfg.approver,
    cap: cfg.cap,
    bucketMs: cfg.bucketMs,
    buckets: cfg.buckets,
    maxRangeMs: cfg.maxRangeMs,
    sessionExpiry: cfg.sessionExpiry,
    channelHash,
    payees: cfg.payees,
    minTtl: cfg.minTtl,
    maxTtl: cfg.maxTtl,
  };
  const guard: PlutusScript = {
    code: applyParamsToScript(
      compiledCode("mandate_guard"),
      [walletCredential, cfg.walletTokenName, guardParamsToData(guardParams)],
      "Mesh",
    ),
    version: "V3",
  };

  const feeCap = feeCapScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: cfg.walletTokenName,
    maxFee: cfg.maxFee,
  });

  // ContractsLibrary's asset allow-list with nothing allowed: the guard caps
  // lovelace, this keeps every native asset in the wallet on a Spend.
  const assetGuard = assetAllowListScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName: cfg.walletTokenName,
    allowed: [],
  });

  const vesting = vestingScript();
  const vestingHash = hash(vesting);
  const refill: PlutusScript = {
    code: applyParamsToScript(
      compiledCode("refill_router"),
      [walletHash, cfg.walletTokenName, vestingHash],
      "Mesh",
    ),
    version: "V3",
  };

  return {
    wallet,
    walletHash,
    walletAddress: smartWalletScriptAddress(wallet, cfg.networkId),
    walletUnit: walletHash + cfg.walletTokenName,
    channel,
    channelHash,
    channelAddress: serializePlutusScript(channel, undefined, cfg.networkId).address,
    guard,
    guardHash: hash(guard),
    guardParams,
    feeCap,
    feeCapHash: hash(feeCap),
    assetGuard,
    assetGuardHash: hash(assetGuard),
    refill,
    refillHash: hash(refill),
    vesting,
    vestingHash,
    vestingAddress: vestingScriptAddress(cfg.networkId),
    spenders: [guard, feeCap, assetGuard],
  };
}

/** The wallet datum with the guard in a given state (the library spenders are stateless). */
export function walletDatum(s: MandateScripts, guardState = initialState(s.guardParams.buckets)): WalletDatum {
  return {
    spenders: [
      { scriptHash: s.guardHash, data: guardStateToData(guardState) },
      { scriptHash: s.feeCapHash, data: 0 },
      { scriptHash: s.assetGuardHash, data: 0 },
    ],
    depositors: [],
  };
}
