/**
 * MANDATE on preprod.
 *
 *   npx tsx src/cli.ts deploy   launch the signer set, the mandate wallet and the budget stream
 *   npx tsx src/cli.ts status   print the live state
 *   npx tsx src/cli.ts refill   claim the vested budget into the wallet
 *   npx tsx src/cli.ts pay <ada>            the agent pays the payee
 *   npx tsx src/cli.ts channel <ada>        the agent opens a voucher channel
 *   npx tsx src/cli.ts settle <cumulative>  the agent signs a voucher, the payee redeems it
 *   npx tsx src/cli.ts close                close every expired channel
 *   npx tsx src/cli.ts attacks              evaluate the attacks against live UTxOs (submits nothing)
 *
 * Wallets come from off-chain/.env.local (see .env.example). The deployment
 * record (no secrets) is written to deployments/preprod.json.
 */

import { resolve } from "node:path";

import {
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
} from "@contracts-library/meshjs";
import { output, type PartEntry, resolveScriptHash, serializeNativeScript } from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

import { channelDatumToData } from "./datum.js";
import { type Deployment, publicScripts, readLive, scriptsOf } from "./deployment.js";
import {
  account,
  type Account,
  build,
  DEPLOYMENT,
  loadEnv,
  makeProvider,
  outputAt,
  type Provider,
  readJson,
  ROOT,
  submit,
  writeJson,
} from "./node.js";
import { mandateScripts, REF_KEYS } from "./scripts.js";
import {
  addSpenderParts,
  budgetDatum,
  closeChannelParts,
  createMandateParts,
  fundParts,
  launchSignerSetParts,
  lovelace,
  lovelaceIn,
  openChannelParts,
  payParts,
  redeemVoucherParts,
  refillParts,
  spendWindow,
  streamBudgetParts,
} from "./tx.js";
import { headroom, initialState, windowTotal } from "./velocity.js";
import { agentPublicKey, signVoucher } from "./voucher.js";

const ADA = 1_000_000n;
const HOUR = 3_600_000;
const WALLET_TOKEN = "4d414e44415445"; // "MANDATE"
const EVIDENCE = resolve(ROOT, "deployments", "preprod-evidence.json");
const ada = (l: bigint) => `${(Number(l) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 6 })} ADA`;

async function roles(provider: Provider) {
  const [owner, agent, approver, payee] = await Promise.all([
    account(provider, "owner", "MNEMONIC_OWNER"),
    account(provider, "agent", "MNEMONIC_AGENT"),
    account(provider, "approver", "MNEMONIC_APPROVER"),
    account(provider, "payee", "MNEMONIC_PAYEE"),
  ]);
  return { owner, agent, approver, payee };
}

function voucherSeed(): string {
  const seed = (process.env.AGENT_VOUCHER_SEED ?? "").trim();
  if (!/^[0-9a-f]{64}$/i.test(seed)) throw new Error("AGENT_VOUCHER_SEED must be 32 bytes hex");
  return seed;
}

function deployment(): Deployment {
  const d = readJson<Deployment>(DEPLOYMENT);
  if (!d) throw new Error("No deployments/preprod.json: run `deploy` first.");
  return d;
}

async function balance(provider: Provider, a: Account): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(a.address);
  return utxos.reduce((n, u) => n + lovelaceIn(u), 0n);
}

// ---------------------------------------------------------------- deploy

async function deploy(provider: Provider): Promise<void> {
  if (readJson(DEPLOYMENT)) throw new Error("deployments/preprod.json exists: this network already has a mandate.");
  const r = await roles(provider);
  const txs: Record<string, string> = {};

  // Fees for the agent, the approver and the payee (test ADA from the owner).
  const topUps: PartEntry[] = [];
  for (const [who, want] of [[r.agent, 40n], [r.approver, 15n], [r.payee, 15n]] as const) {
    if ((await balance(provider, who)) < 5n * ADA) {
      topUps.push(output({ address: who.address, value: lovelace(want * ADA) }));
    }
  }
  if (topUps.length) {
    txs.fees = await submit(provider, r.owner, topUps);
    console.log(`fees sent to the role wallets: ${txs.fees}`);
  }

  // 1. The signer set: {agent, approver}, 1 of 2, owned by the owner.
  const settingsSeed = (await r.owner.wallet.getUtxos())[0];
  const settings = settingsScript({
    seedUtxo: settingsSeed.input,
    proposeAuth: { kind: "key", hash: r.owner.keyHash },
    applyAuth: { kind: "key", hash: r.owner.keyHash },
    applyDelay: HOUR,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const settingsPolicy = resolveScriptHash(settings.code, settings.version);
  const settingsAddress = settingsScriptAddress(settings, 0);
  txs.settings = await submit(
    provider,
    r.owner,
    launchSignerSetParts({
      settings,
      seedUtxo: settingsSeed,
      owner: r.owner.keyHash,
      members: [r.agent.keyHash, r.approver.keyHash],
      threshold: 1,
    }),
  );
  console.log(`signer set launched: ${txs.settings}`);

  // 2. The mandate: 250 ADA per rolling 24 h, one payee, 14-day agent session.
  const walletSeed = (await r.owner.wallet.getUtxos())[0];
  const now = Date.now();
  const config: Deployment["config"] = {
    walletSeed: walletSeed.input,
    settingsPolicy,
    walletTokenName: WALLET_TOKEN,
    owner: r.owner.keyHash,
    agent: r.agent.keyHash,
    agentVk: agentPublicKey(voucherSeed()),
    approver: r.approver.keyHash,
    cap: (250n * ADA).toString(),
    bucketMs: HOUR,
    buckets: 24,
    maxRangeMs: 900_000,
    sessionExpiry: now + 14 * 24 * HOUR,
    payees: [r.payee.address],
    minTtl: 10 * 60_000,
    maxTtl: 7 * 24 * HOUR,
    maxFee: 5_000_000,
  };
  const s = mandateScripts({ ...config, cap: BigInt(config.cap), networkId: 0 });
  txs.mandate = await submit(
    provider,
    r.owner,
    createMandateParts(s, { seedUtxo: walletSeed, walletTokenName: WALLET_TOKEN, owner: r.owner.keyHash, networkId: 0 }),
  );
  console.log(`mandate wallet minted: ${txs.mandate}`);

  let wallet = await outputAt(provider, txs.mandate, s.walletAddress, s.walletUnit);
  txs.fund = await submit(provider, r.owner, fundParts(s, wallet, initialState(config.buckets), 300n * ADA));
  console.log(`wallet funded with 300 ADA: ${txs.fund}`);

  // 3. Working capital: 2,000 ADA streamed over 7 days into the wallet only.
  const budget = { total: (2_000n * ADA).toString(), startTime: now - HOUR, endTime: now + 7 * 24 * HOUR, recoveryTime: now + 30 * 24 * HOUR };
  txs.budget = await submit(
    provider,
    r.owner,
    streamBudgetParts(s, {
      owner: r.owner.keyHash,
      total: BigInt(budget.total),
      startTime: budget.startTime,
      endTime: budget.endTime,
      recoveryTime: budget.recoveryTime,
      registerRouter: true,
      networkId: 0,
    }),
  );
  console.log(`budget stream locked: ${txs.budget}`);

  const record: Deployment = {
    network: "preprod",
    createdAt: new Date().toISOString(),
    config,
    roles: { owner: r.owner.address, agent: r.agent.address, approver: r.approver.address, payee: r.payee.address },
    settings: { address: settingsAddress, unit: settingsPolicy + SETTINGS_TOKEN_NAME },
    budget,
    scripts: { ...publicScripts(s), settingsPolicyId: settingsPolicy, settingsAddress },
    txs,
  };
  writeJson(DEPLOYMENT, record);
  console.log(`\nwritten ${DEPLOYMENT}`);
}

// ---------------------------------------------------------------- actions

async function status(provider: Provider): Promise<void> {
  const d = deployment();
  const s = scriptsOf(d);
  const live = await readLive(provider, d, s);
  const cap = BigInt(d.config.cap);
  console.log(`wallet      ${s.walletAddress}`);
  console.log(`balance     ${ada(lovelaceIn(live.wallet))}`);
  console.log(`window      ${ada(windowTotal(live.guard))} of ${ada(cap)} in the last ${d.config.buckets} h`);
  console.log(`headroom    ${ada(headroom(live.guard, cap, d.config.buckets, d.config.bucketMs, Date.now()))}`);
  console.log(`session     until ${new Date(d.config.sessionExpiry).toISOString()}`);
  console.log(`budget      ${live.budget ? ada(lovelaceIn(live.budget)) + " still streaming" : "fully claimed"}`);
  for (const c of live.channels) {
    console.log(`channel     ${ada(lovelaceIn(c.utxo))} left, ${ada(c.datum.claimed)} paid, closes ${new Date(c.datum.timeout).toISOString()}`);
  }
}

async function refill(provider: Provider): Promise<string> {
  const d = deployment();
  const s = scriptsOf(d);
  const { agent } = await roles(provider);
  const live = await readLive(provider, d, s);
  if (!live.budget) throw new Error("budget fully claimed");
  const datum = budgetDatum(s, { owner: d.config.owner, ...d.budget, total: BigInt(d.budget.total) });
  const { parts, amount } = refillParts(s, {
    vestingUtxo: live.budget,
    datum,
    validFrom: Math.floor(Date.now() / 1000) * 1000 - 60_000,
    walletUtxo: live.wallet,
    guardState: live.guard,
  });
  const hash = await submit(provider, agent, parts);
  console.log(`refilled ${ada(amount)}: ${hash}`);
  return hash;
}

async function pay(provider: Provider, amountAda: number): Promise<string> {
  const d = deployment();
  const s = scriptsOf(d);
  const { agent, payee } = await roles(provider);
  const live = await readLive(provider, d, s);
  const { parts } = payParts(s, {
    walletUtxo: live.wallet,
    settingsUtxo: live.settings,
    guardState: live.guard,
    window: spendWindow(Date.now(), s),
    signers: [agent.keyHash],
    to: payee.address,
    amount: BigInt(Math.round(amountAda * 1e6)),
  });
  const hash = await submit(provider, agent, parts);
  console.log(`paid ${amountAda} ADA to the payee: ${hash}`);
  return hash;
}

async function channel(provider: Provider, amountAda: number, hours = 2): Promise<string> {
  const d = deployment();
  const s = scriptsOf(d);
  const { agent, payee } = await roles(provider);
  const live = await readLive(provider, d, s);
  const w = spendWindow(Date.now(), s);
  const open = openChannelParts(s, {
    walletUtxo: live.wallet,
    settingsUtxo: live.settings,
    guardState: live.guard,
    window: w,
    signers: [agent.keyHash],
    payee: payee.keyHash,
    agentVk: d.config.agentVk,
    walletTokenName: d.config.walletTokenName,
    amount: BigInt(Math.round(amountAda * 1e6)),
    timeout: w.validUntil + hours * HOUR,
  });
  const hash = await submit(provider, agent, open.parts);
  console.log(`channel of ${amountAda} ADA opened to the payee (id ${open.datum.channelId}): ${hash}`);
  return hash;
}

async function settle(provider: Provider, cumulativeAda: number): Promise<string> {
  const d = deployment();
  const s = scriptsOf(d);
  const { payee } = await roles(provider);
  const live = await readLive(provider, d, s);
  const c = live.channels.find((x) => x.datum.payee === payee.keyHash);
  if (!c) throw new Error("no open channel to the payee");
  const voucher = signVoucher(voucherSeed(), s.channelHash, c.datum.channelId, BigInt(Math.round(cumulativeAda * 1e6)));
  const hash = await submit(
    provider,
    payee,
    redeemVoucherParts(s, { channelUtxo: c.utxo, datum: c.datum, voucher, payeeAddress: payee.address }),
  );
  console.log(`payee settled a voucher for ${cumulativeAda} ADA cumulative: ${hash}`);
  return hash;
}

async function closeExpired(provider: Provider): Promise<void> {
  const d = deployment();
  const s = scriptsOf(d);
  const { agent } = await roles(provider);
  for (;;) {
    const live = await readLive(provider, d, s);
    const c = live.channels.find((x) => x.datum.timeout < Date.now() - 60_000);
    if (!c) break;
    const hash = await submit(
      provider,
      agent,
      closeChannelParts(s, {
        channelUtxo: c.utxo,
        walletUtxo: live.wallet,
        guardState: live.guard,
        validFrom: Math.floor(Date.now() / 1000) * 1000 - 30_000,
      }),
    );
    console.log(`closed a channel, ${ada(lovelaceIn(c.utxo))} back in the wallet: ${hash}`);
  }
}

/** Owner: add the library asset guard to a wallet minted before it existed. */
async function addAssetGuard(provider: Provider): Promise<void> {
  const d = deployment();
  const s = scriptsOf(d);
  const { owner } = await roles(provider);
  const walletUtxos = await provider.fetchAddressUTxOs(s.walletAddress, s.walletUnit);
  const wallet = walletUtxos[0];
  const { guardStateInWallet } = await import("./datum.js");
  const guardState = guardStateInWallet(wallet.output.plutusData ?? "", s.guardHash);
  const hash = await submit(provider, owner, addSpenderParts(s, { walletUtxo: wallet, guardState, owner: owner.keyHash, script: s.assetGuard }));
  d.txs.assetGuard = hash;
  d.scripts = { ...d.scripts, ...publicScripts(s) };
  writeJson(DEPLOYMENT, d);
  console.log(`asset guard added to the wallet: ${hash}`);
}

/**
 * Publish the scripts a wallet spend uses as reference scripts, each in its own
 * output at an address no key can spend from (a native script requiring a
 * signature by a key hash nobody holds), and record them in the deployment.
 */
async function publishRefs(provider: Provider): Promise<void> {
  const d = deployment();
  const s = scriptsOf(d);
  const { owner } = await roles(provider);
  const nobody = bytesToHex(blake2b(utf8ToBytes("mandate reference scripts: unspendable"), { dkLen: 28 }));
  const lock = serializeNativeScript({ type: "sig", keyHash: nobody }, undefined, 0).address;
  d.refs = d.refs ?? {};
  for (const key of REF_KEYS) {
    if (d.refs[key]) continue;
    // Min ada for an output is about 4,310 lovelace per byte it takes up.
    const bytes = BigInt(s[key].code.length / 2 + 300);
    const hash = await submit(provider, owner, [output({ address: lock, value: lovelace(bytes * 4_310n + 1_000_000n), scriptRef: s[key] })]);
    const outs = await provider.fetchUTxOs(hash);
    const at = outs.find((u) => u.output.address === lock);
    if (!at) throw new Error(`reference output for ${key} not found in ${hash}`);
    d.refs[key] = `${hash}#${at.input.outputIndex}`;
    writeJson(DEPLOYMENT, d);
    console.log(`reference script ${key}: ${d.refs[key]}`);
  }
}

// ---------------------------------------------------------------- attacks

interface Evidence {
  attack: string;
  expected: string;
  outcome: "rejected" | "accepted";
  rejectedBy?: string;
  detail: string;
  evaluatedAt: string;
}

/**
 * Build each attack against the live preprod UTxOs. Building evaluates every
 * script locally with the real compiled validators, so a rejected attack never
 * reaches the chain; nothing is signed or submitted here.
 */
async function attacks(provider: Provider): Promise<void> {
  const d = deployment();
  const s = scriptsOf(d);
  const { agent, payee, owner } = await roles(provider);
  const live = await readLive(provider, d, s);
  const names: Record<string, string> = {
    [s.guardHash]: "mandate_guard",
    [s.channelHash]: "voucher_channel",
    [s.refillHash]: "refill_router",
    [s.feeCapHash]: "fee_cap (library)",
    [s.assetGuardHash]: "asset_allow_list (library)",
  };
  const results: Evidence[] = [];
  const common = {
    walletUtxo: live.wallet,
    settingsUtxo: live.settings,
    guardState: live.guard,
    signers: [agent.keyHash],
  };

  async function attempt(attack: string, expected: string, parts: PartEntry[], payer: Account = agent) {
    let outcome: Evidence["outcome"] = "accepted";
    let rejectedBy: string | undefined;
    let detail = "the transaction built and every script approved it";
    try {
      await build(provider, payer, parts);
    } catch (err) {
      outcome = "rejected";
      const text = String((err as Error)?.message ?? err);
      const hit = Object.keys(names).find((h) => text.includes(h));
      rejectedBy = hit ? names[hit] : undefined;
      detail = text.split("\n")[0].slice(0, 240);
    }
    results.push({ attack, expected, outcome, rejectedBy, detail, evaluatedAt: new Date().toISOString() });
    console.log(`${outcome === "rejected" ? "rejected" : "ACCEPTED"}  ${attack}${rejectedBy ? `  (by ${rejectedBy})` : ""}`);
  }

  const now = Date.now();
  const w = spendWindow(now, s);
  const cap = BigInt(d.config.cap);
  const left = headroom(live.guard, cap, d.config.buckets, d.config.bucketMs, now);

  await attempt("prompt injection: pay an address that is not on the allow-list", "mandate_guard",
    payParts(s, { ...common, window: w, to: owner.address, amount: 5n * ADA }).parts);
  await attempt("smurfing: one ADA past the rolling 24 h cap, agent alone", "mandate_guard",
    payParts(s, { ...common, window: w, to: payee.address, amount: left + ADA }).parts);
  await attempt("clock jump: a 12-hour validity range to skip the window", "mandate_guard",
    payParts(s, { ...common, window: { validFrom: w.validFrom, validUntil: w.validFrom + 12 * HOUR }, to: payee.address, amount: ADA }).parts);

  const open = openChannelParts(s, {
    ...common, window: w, payee: payee.keyHash, agentVk: d.config.agentVk,
    walletTokenName: d.config.walletTokenName, amount: 10n * ADA, timeout: w.validUntil + 2 * HOUR,
  });
  await attempt("shadow channel: a second channel to an attacker in the same spend", "mandate_guard", [
    ...open.parts,
    output({
      address: s.channelAddress,
      value: lovelace(5n * ADA),
      datum: { type: "inline", data: channelDatumToData({ ...open.datum, payee: owner.keyHash }) },
    }),
  ]);
  const longOpen = openChannelParts(s, {
    ...common, window: w, payee: payee.keyHash, agentVk: d.config.agentVk,
    walletTokenName: d.config.walletTokenName, amount: 10n * ADA, timeout: now + 60 * 24 * HOUR,
  });
  await attempt("timeout griefing: a channel that locks funds for 60 days", "mandate_guard", longOpen.parts);

  const c = live.channels[0];
  if (c && c.datum.claimed > 0n) {
    const replay = { channelId: c.datum.channelId, cumulative: c.datum.claimed, signature: signVoucher(voucherSeed(), s.channelHash, c.datum.channelId, c.datum.claimed).signature };
    await attempt("voucher replay: settle the already-settled voucher again", "voucher_channel",
      redeemVoucherParts(s, { channelUtxo: c.utxo, datum: c.datum, voucher: replay, payeeAddress: payee.address }), payee);
    const forged = signVoucher("11".repeat(32), s.channelHash, c.datum.channelId, c.datum.claimed + 5n * ADA);
    await attempt("forged voucher: signed by a key that is not the agent's", "voucher_channel",
      redeemVoucherParts(s, { channelUtxo: c.utxo, datum: c.datum, voucher: forged, payeeAddress: payee.address }), payee);
    await attempt("early close: pull a live channel back before its timeout", "voucher_channel",
      closeChannelParts(s, { channelUtxo: c.utxo, walletUtxo: live.wallet, guardState: live.guard, validFrom: Math.floor(now / 1000) * 1000 - 30_000 }));
  }

  if (live.budget) {
    const datum = budgetDatum(s, { owner: d.config.owner, ...d.budget, total: BigInt(d.budget.total) });
    const { parts, amount } = refillParts(s, {
      vestingUtxo: live.budget, datum, validFrom: Math.floor(now / 1000) * 1000 - 60_000,
      walletUtxo: live.wallet, guardState: live.guard,
    });
    await attempt("refill spoof: claim the budget stream to the agent instead of the wallet", "refill_router",
      // At least 2 ADA so the output is valid and the router itself must judge it.
      [parts[0] as PartEntry, output({ address: agent.address, value: lovelace(amount > 2n * ADA ? amount : 2n * ADA) })]);
  }

  writeJson(EVIDENCE, { network: "preprod", walletUtxo: `${live.wallet.input.txHash}#${live.wallet.input.outputIndex}`, results });
  console.log(`\nwritten ${EVIDENCE}`);
}

// ------------------------------------------------------------------ main

async function main(): Promise<void> {
  loadEnv();
  const provider = makeProvider();
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case "deploy": return deploy(provider);
    case "status": return status(provider);
    case "refill": await refill(provider); return;
    case "pay": await pay(provider, Number(arg ?? 10)); return;
    case "channel": await channel(provider, Number(arg ?? 25), Number(process.argv[4] ?? 2)); return;
    case "settle": await settle(provider, Number(arg ?? 3)); return;
    case "close": return closeExpired(provider);
    case "attacks": return attacks(provider);
    case "add-asset-guard": return addAssetGuard(provider);
    case "publish-refs": return publishRefs(provider);
    default:
      console.log("usage: cli.ts deploy|status|refill|pay <ada>|channel <ada>|settle <ada>|close|attacks");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
