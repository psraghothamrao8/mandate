/**
 * MANDATE transactions, as composable Mesh 2 parts. Wallet lifecycle steps
 * (mint, deposit, settings) use the contracts-library builders as they are;
 * spends that open a channel need a datum on the payout, so they are built
 * here from the same primitives the library uses.
 */

import {
  claimParts,
  launchParts,
  lockParts,
  registerWithdrawalScript,
  requiredRemainder,
  type SettingsDatum,
  walletConfigToData,
  walletDatumToData,
  walletDepositParts,
  walletDepositRedeemer,
  authorizationParts,
  walletMintRedeemer,
  walletUpdatePermissionsParts,
  walletSpendRedeemer,
  type VestingDatum,
} from "@contracts-library/meshjs";
import {
  type Asset,
  guard,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  spend,
  type UTxO,
  validity,
  withdrawal,
  mConStr0,
  mint,
  resolveScriptHash,
} from "@meshsdk/core";

import {
  type ChannelDatum,
  channelDatumToData,
  closeRedeemer,
  type GuardState,
  redeemRedeemer,
} from "./datum.js";
import { type MandateScripts, scriptSource, spenderSources, walletDatum } from "./scripts.js";
import { advance } from "./velocity.js";
import { channelIdOf, type Voucher } from "./voucher.js";

export const lovelace = (n: bigint): Asset[] => [
  { unit: "lovelace", quantity: n.toString() },
];

export function lovelaceIn(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

function minusLovelace(amount: Asset[], n: bigint): Asset[] {
  return amount.map((a) =>
    a.unit === "lovelace"
      ? { unit: "lovelace", quantity: (BigInt(a.quantity) - n).toString() }
      : a,
  );
}

// --------------------------------------------------------------- setup

/** Launch the Settings instance holding the wallet's signer set. */
export function launchSignerSetParts(p: {
  settings: PlutusScript;
  seedUtxo: UTxO;
  owner: string;
  members: string[];
  threshold: number;
}): PartEntry[] {
  const datum: SettingsDatum = {
    current: walletConfigToData({ members: p.members, threshold: p.threshold }),
    next: null,
    nextApply: null,
  };
  return launchParts({
    script: p.settings,
    seedUtxo: p.seedUtxo,
    datum,
    applyAuth: { kind: "key", hash: p.owner },
  });
}

/**
 * Mint the mandate wallet with its spenders registered. The library's
 * `walletMintParts` gives the new wallet output a fixed 1.5 ADA, which is
 * below the minimum once the datum lists three spenders (about 1.54 ADA), so
 * this builds the same mint from the library's own pieces with 2 ADA.
 */
export const WALLET_START_LOVELACE = 2_000_000n;

export function createMandateParts(s: MandateScripts, p: {
  seedUtxo: UTxO;
  walletTokenName: string;
  owner: string;
  networkId: 0 | 1;
}): PartEntry[] {
  const policyId = resolveScriptHash(s.wallet.code, s.wallet.version);
  return [
    authorizationParts({ kind: "key", hash: p.owner }, undefined),
    s.spenders.map(registerWithdrawalScript),
    mint.plutus({
      script: s.wallet,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output("wallet")) },
      assets: { [p.walletTokenName]: 1n },
    }),
    spend.pubKey({ utxo: p.seedUtxo }),
    output({
      label: "wallet",
      address: s.walletAddress,
      value: { lovelace: WALLET_START_LOVELACE, [policyId + p.walletTokenName]: 1n },
      datum: { type: "inline", data: walletDatumToData(walletDatum(s)) },
    }),
  ];
}

/**
 * The owner adds a spender to a live wallet with the library's
 * UpdatePermissions (used to add the asset guard to the preprod wallet).
 */
export function addSpenderParts(s: MandateScripts, p: {
  walletUtxo: UTxO;
  guardState: GuardState;
  owner: string;
  script: PlutusScript;
}): PartEntry[] {
  return walletUpdatePermissionsParts({
    script: s.wallet,
    walletUtxo: p.walletUtxo,
    newDatum: walletDatum(s, p.guardState),
    admin: { kind: "key", hash: p.owner },
    registerScripts: [p.script],
  });
}

/**
 * Anyone may top the wallet up (it has no depositor scripts): the library's
 * `Deposit`, with the wallet script inline or from its reference UTxO.
 */
export function fundParts(s: MandateScripts, walletUtxo: UTxO, guardState: GuardState, amount: bigint): PartEntry[] {
  if (!s.refs?.wallet) {
    return walletDepositParts({
      script: s.wallet,
      walletUtxo,
      datum: walletDatum(s, guardState),
      deposit: lovelace(amount),
    });
  }
  return [
    spend.plutus({
      utxo: walletUtxo,
      script: scriptSource(s, "wallet"),
      redeemer: { data: (tx) => walletDepositRedeemer(tx.output("wallet")) },
    }),
    output({
      label: "wallet",
      address: walletUtxo.output.address,
      value: plusLovelace(walletUtxo.output.amount, amount),
      datum: { type: "inline", data: walletDatumToData(walletDatum(s, guardState)) },
    }),
  ];
}

function plusLovelace(amount: Asset[], n: bigint): Asset[] {
  return amount.map((a) =>
    a.unit === "lovelace" ? { unit: "lovelace", quantity: (BigInt(a.quantity) + n).toString() } : a,
  );
}

/**
 * Stream `total` lovelace to the wallet between `startTime` and `endTime`
 * through the library's linear vesting contract, with `refill_router` as the
 * beneficiary. The router's stake credential is registered here so it can
 * authorize claims; `owner` can recover what is left after `recoveryTime`.
 */
export function streamBudgetParts(s: MandateScripts, p: {
  owner: string;
  total: bigint;
  startTime: number;
  endTime: number;
  recoveryTime: number;
  registerRouter: boolean;
  networkId: 0 | 1;
}): PartEntry[] {
  return [
    p.registerRouter && registerWithdrawalScript(s.refill),
    lockParts({
      datum: budgetDatum(s, p),
      lockAssets: lovelace(p.total),
      networkId: p.networkId,
    }),
  ];
}

export function budgetDatum(s: MandateScripts, p: {
  owner: string;
  total: bigint;
  startTime: number;
  endTime: number;
  recoveryTime: number;
}): VestingDatum {
  return {
    beneficiary: { kind: "script", hash: s.refillHash },
    locker: { kind: "key", hash: p.owner },
    vesting: [{ policyId: "", assetName: "", total: p.total }],
    startTime: p.startTime,
    endTime: p.endTime,
    recoveryTime: p.recoveryTime,
  };
}

/** Ada the vesting continuation keeps at least (the library floors to it). */
export const VESTING_MIN_UTXO = 2_000_000n;

/** How much a claim at `validFrom` releases from `vestingUtxo`. */
export function claimable(vestingUtxo: UTxO, datum: VestingDatum, validFrom: number): bigint {
  const remainder = requiredRemainder(datum, validFrom).find(
    (a) => a.policyId === "" && a.assetName === "",
  );
  const kept =
    remainder === undefined
      ? 0n
      : remainder.total < VESTING_MIN_UTXO
        ? VESTING_MIN_UTXO
        : remainder.total;
  return lovelaceIn(vestingUtxo) - kept;
}

/**
 * Claim the vested part of the budget straight into the wallet. Anyone may
 * submit it: `refill_router` only lets the claim land in the wallet.
 */
export function refillParts(s: MandateScripts, p: {
  vestingUtxo: UTxO;
  datum: VestingDatum;
  validFrom: number;
  walletUtxo: UTxO;
  guardState: GuardState;
}): { parts: PartEntry[]; amount: bigint } {
  const amount = claimable(p.vestingUtxo, p.datum, p.validFrom);
  return {
    amount,
    parts: [
      claimParts({
        vestingUtxo: p.vestingUtxo,
        datum: p.datum,
        validFrom: p.validFrom,
        authorizer: { scriptCbor: s.refill.code },
        minUtxoLovelace: VESTING_MIN_UTXO,
      }),
      fundParts(s, p.walletUtxo, p.guardState, amount),
    ],
  };
}

// ------------------------------------------------------------ spending

export interface SpendWindow {
  /** POSIX ms, a whole second: the guard's bucket is `validFrom / bucketMs`. */
  validFrom: number;
  validUntil: number;
}

/**
 * A validity window around `nowMs` that the guard accepts: from `backMs`
 * before now to `aheadMs` after it, never wider than the guard's
 * `max_range_ms`. Keep `aheadMs` inside the node's time horizon (36 h on
 * public networks, much less on a local devnet).
 */
export function spendWindow(
  nowMs: number,
  s: MandateScripts,
  opts: { backMs?: number; aheadMs?: number } = {},
): SpendWindow {
  const validFrom = Math.floor(nowMs / 1000) * 1000 - (opts.backMs ?? 60_000);
  const width = Math.min(
    s.guardParams.maxRangeMs - 1_000,
    (opts.backMs ?? 60_000) + (opts.aheadMs ?? 480_000),
  );
  return { validFrom, validUntil: validFrom + width };
}

interface SpendCommon {
  walletUtxo: UTxO;
  settingsUtxo: UTxO;
  guardState: GuardState;
  window: SpendWindow;
  /** Signers: the agent, plus the approver for an escalated spend. */
  signers: string[];
}

function walletSpend(
  s: MandateScripts,
  p: SpendCommon,
  outflow: bigint,
  payouts: PartEntry[],
): { parts: PartEntry[]; next: GuardState } {
  const g = s.guardParams;
  const next = advance(
    p.guardState,
    g.buckets,
    Math.floor(p.window.validFrom / g.bucketMs),
    outflow,
  );
  return {
    next,
    parts: [
      p.signers.map((keyHash) => guard.pubKey({ keyHash })),
      spenderSources(s).map((script) =>
        withdrawal.plutus({ script, redeemer: { data: mConStr0([]) }, amount: 0n }),
      ),
      validity({ from: p.window.validFrom, until: p.window.validUntil }),
      spend.plutus({
        utxo: p.walletUtxo,
        script: scriptSource(s, "wallet"),
        redeemer: { data: walletSpendRedeemer() },
      }),
      referenceInput({ utxo: p.settingsUtxo }),
      payouts,
      output({
        label: "wallet",
        address: p.walletUtxo.output.address,
        value: minusLovelace(p.walletUtxo.output.amount, outflow),
        datum: { type: "inline", data: walletDatumToData(walletDatum(s, next)) },
      }),
    ],
  };
}

/** Pay `amount` from the wallet to `to`. */
export function payParts(
  s: MandateScripts,
  p: SpendCommon & { to: string; amount: bigint },
): { parts: PartEntry[]; next: GuardState } {
  return walletSpend(s, p, p.amount, [output({ address: p.to, value: lovelace(p.amount) })]);
}

/**
 * Open a voucher channel of `amount` to `payee` (a payment key hash), closing
 * after `timeout`. Returns the channel id the agent signs vouchers for.
 */
export function openChannelParts(
  s: MandateScripts,
  p: SpendCommon & {
    payee: string;
    agentVk: string;
    walletTokenName: string;
    amount: bigint;
    timeout: number;
  },
): { parts: PartEntry[]; next: GuardState; datum: ChannelDatum } {
  const datum: ChannelDatum = {
    payee: p.payee,
    agentVk: p.agentVk,
    walletToken: p.walletTokenName,
    channelId: channelIdOf(p.walletUtxo.input.txHash, p.walletUtxo.input.outputIndex),
    claimed: 0n,
    timeout: p.timeout,
  };
  const { parts, next } = walletSpend(s, p, p.amount, [
    output({
      address: s.channelAddress,
      value: lovelace(p.amount),
      datum: { type: "inline", data: channelDatumToData(datum) },
    }),
  ]);
  return { parts, next, datum };
}

// ------------------------------------------------------------- channels

/** The payee settles the latest voucher. */
export function redeemVoucherParts(
  s: MandateScripts,
  p: { channelUtxo: UTxO; datum: ChannelDatum; voucher: Voucher; payeeAddress: string },
): PartEntry[] {
  // A voucher at or below `claimed` owes nothing: the builder still makes the
  // transaction (so the validator can be shown refusing it), with no payout.
  const delta = p.voucher.cumulative > p.datum.claimed ? p.voucher.cumulative - p.datum.claimed : 0n;
  const remaining = lovelaceIn(p.channelUtxo) - delta;
  return [
    spend.plutus({
      utxo: p.channelUtxo,
      script: scriptSource(s, "channel"),
      redeemer: { data: redeemRedeemer(p.voucher.cumulative, p.voucher.signature) },
    }),
    guard.pubKey({ keyHash: p.datum.payee }),
    delta > 0n && output({ address: p.payeeAddress, value: lovelace(delta) }),
    remaining > 0n &&
      output({
        address: p.channelUtxo.output.address,
        value: lovelace(remaining),
        datum: {
          type: "inline",
          data: channelDatumToData({ ...p.datum, claimed: p.voucher.cumulative }),
        },
      }),
  ];
}

/** After the timeout, anyone returns the remainder into the wallet. */
export function closeChannelParts(
  s: MandateScripts,
  p: { channelUtxo: UTxO; walletUtxo: UTxO; guardState: GuardState; validFrom: number },
): PartEntry[] {
  return [
    spend.plutus({
      utxo: p.channelUtxo,
      script: scriptSource(s, "channel"),
      redeemer: { data: closeRedeemer() },
    }),
    validity({ from: p.validFrom }),
    fundParts(s, p.walletUtxo, p.guardState, lovelaceIn(p.channelUtxo)),
  ];
}
