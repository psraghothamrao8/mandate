/**
 * MANDATE end to end on a Yaci DevKit devnet: the whole lifecycle with real
 * transactions, and every attack the design defends against. Runs inside
 * `just test` (the devnet component starts a throwaway devnet and runs this
 * suite with INDEXER_URL set); skips when no devnet is reachable.
 *
 * Accounts are throwaway devnet wallets funded by the devnet faucet.
 */

import {
  type SettingsParams,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
} from "@contracts-library/meshjs";
import {
  output,
  type PartEntry,
  resolveScriptHash,
  type UTxO,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./blueprint.js";
import { channelDatumToData, type GuardState } from "./datum.js";
import {
  type Account,
  buildWith,
  chainNowMs,
  fundedAccount,
  makeProvider,
  NETWORK_ID,
  REACHABLE,
  scriptOutputOf,
  signAndSubmit,
  waitForTx,
  waitUntilChainTimeMs,
} from "./devnet.js";
import { type MandateConfig, type MandateScripts, mandateScripts } from "./scripts.js";
import {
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
import { headroom, initialState } from "./velocity.js";
import { agentPublicKey, newAgentSeed, signVoucher } from "./voucher.js";

const ADA = 1_000_000n;
const WALLET_TOKEN = "4d414e44415445"; // "MANDATE"
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
const canRun = REACHABLE && hasBundledBlueprint();

if (requireDevnet && (process.env.INDEXER_URL ?? "") !== "" && !canRun) {
  describe("MANDATE e2e", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET", () => {
      throw new Error("Devnet is live but the suite cannot run (blueprint missing?)");
    });
  });
}

describe.skipIf(!canRun)("MANDATE on a Yaci devnet", () => {
  const provider = makeProvider();
  let owner: Account, agent: Account, approver: Account, payee: Account, attacker: Account;
  let s: MandateScripts;
  let cfg: MandateConfig;
  let settingsUtxo: UTxO;
  let wallet: UTxO;
  let state: GuardState;
  const voucherSeed = newAgentSeed();

  /** Build, sign by every signer, submit, wait. */
  async function submit(payer: Account, parts: PartEntry[], cosigners: Account[] = []): Promise<string> {
    let tx = await buildWith(provider, payer, parts);
    tx = await payer.wallet.signTx(tx, true);
    for (const c of cosigners) tx = await c.wallet.signTx(tx, true);
    // Submit through the payer's wallet: that clears its 10 s UTxO cache, so
    // the next build never reuses an input this transaction just spent.
    const hash = await payer.wallet.submitTx(tx);
    await waitForTx(provider, hash);
    return hash;
  }

  /** Expect `build` to fail script evaluation in the script `scriptHash`. */
  async function rejectedBy(build: Promise<unknown>, scriptHash: string): Promise<void> {
    let message = "";
    try {
      await build;
    } catch (err) {
      message = String((err as Error)?.message ?? err) + JSON.stringify(err, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    }
    expect(message, "the transaction should have been rejected").not.toBe("");
    expect(message).toContain(scriptHash);
  }

  async function refreshWallet(hash: string): Promise<void> {
    wallet = await scriptOutputOf(provider, hash, s.walletAddress);
  }

  async function window() {
    // The devnet's time horizon is short: stay well inside it.
    return spendWindow(await chainNowMs(), s, { backMs: 20_000, aheadMs: 40_000 });
  }

  beforeAll(async () => {
    // One at a time: the devnet faucet rejects concurrent top-ups.
    owner = await fundedAccount(provider, [5_000, 5_000]);
    agent = await fundedAccount(provider, [1_000]);
    approver = await fundedAccount(provider, [100]);
    payee = await fundedAccount(provider, [100]);
    attacker = await fundedAccount(provider, [100]);

    // 1. Settings: the wallet's signer set is {agent, approver}, 1 of 2.
    const settingsSeed = (await owner.wallet.getUtxos())[0];
    const settingsParams: SettingsParams = {
      seedUtxo: settingsSeed.input,
      proposeAuth: { kind: "key", hash: owner.keyHash },
      applyAuth: { kind: "key", hash: owner.keyHash },
      applyDelay: 60_000,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    };
    const settings = settingsScript(settingsParams);
    const settingsHash = await submit(
      owner,
      launchSignerSetParts({
        settings,
        seedUtxo: settingsSeed,
        owner: owner.keyHash,
        members: [agent.keyHash, approver.keyHash],
        threshold: 1,
      }),
    );
    settingsUtxo = await scriptOutputOf(
      provider,
      settingsHash,
      settingsScriptAddress(settings, NETWORK_ID),
    );

    // 2. The mandate: 100 ADA per rolling 5 minutes, payee allow-listed.
    const walletSeed = (await owner.wallet.getUtxos())[0];
    const now = await chainNowMs();
    cfg = {
      walletSeed: walletSeed.input,
      settingsPolicy: resolveScriptHash(settings.code, settings.version),
      walletTokenName: WALLET_TOKEN,
      owner: owner.keyHash,
      agent: agent.keyHash,
      agentVk: agentPublicKey(voucherSeed),
      approver: approver.keyHash,
      cap: 100n * ADA,
      bucketMs: 60_000,
      buckets: 5,
      maxRangeMs: 600_000,
      sessionExpiry: now + 24 * 3_600_000,
      payees: [payee.address],
      minTtl: 30_000,
      maxTtl: 3_600_000,
      maxFee: 5_000_000,
      networkId: 0,
    };
    s = mandateScripts(cfg);
    await refreshWallet(
      await submit(
        owner,
        createMandateParts(s, {
          seedUtxo: walletSeed,
          walletTokenName: WALLET_TOKEN,
          owner: owner.keyHash,
          networkId: 0,
        }),
      ),
    );
    state = initialState(cfg.buckets);
    await refreshWallet(await submit(owner, fundParts(s, wallet, state, 500n * ADA)));
  }, 600_000);

  it("streams working capital only into the wallet", async () => {
    const now = await chainNowMs();
    const budget = {
      owner: owner.keyHash,
      total: 300n * ADA,
      startTime: now - 60_000,
      endTime: now + 120_000,
      recoveryTime: now + 86_400_000,
    };
    const lockHash = await submit(
      owner,
      streamBudgetParts(s, { ...budget, registerRouter: true, networkId: 0 }),
    );
    let vesting = await scriptOutputOf(provider, lockHash, s.vestingAddress);
    const datum = budgetDatum(s, budget);

    // Refill spoof: the vested part claimed to the agent instead of the wallet.
    const validFrom = Math.floor((await chainNowMs()) / 1000) * 1000 - 20_000;
    const { parts: good, amount } = refillParts(s, {
      vestingUtxo: vesting,
      datum,
      validFrom,
      walletUtxo: wallet,
      guardState: state,
    });
    expect(amount).toBeGreaterThan(0n);
    const spoof: PartEntry[] = [
      good[0] as PartEntry,
      output({ address: agent.address, value: lovelace(amount) }),
    ];
    await rejectedBy(buildWith(provider, agent, spoof), s.refillHash);

    // The real refill: anyone may submit it, the money lands in the wallet.
    const before = lovelaceIn(wallet);
    const hash = await submit(attacker, good);
    await refreshWallet(hash);
    expect(lovelaceIn(wallet)).toBe(before + amount);
    vesting = await scriptOutputOf(provider, hash, s.vestingAddress);
    expect(lovelaceIn(vesting)).toBe(300n * ADA - amount);
  }, 300_000);

  it("pays an allow-listed payee within the mandate", async () => {
    const before = lovelaceIn(wallet);
    const { parts, next } = payParts(s, {
      walletUtxo: wallet,
      settingsUtxo,
      guardState: state,
      window: await window(),
      signers: [agent.keyHash],
      to: payee.address,
      amount: 10n * ADA,
    });
    await refreshWallet(await submit(agent, parts));
    state = next;
    expect(lovelaceIn(wallet)).toBe(before - 10n * ADA);
  }, 120_000);

  it("blocks a prompt-injected payment to an unknown address", async () => {
    const { parts } = payParts(s, {
      walletUtxo: wallet,
      settingsUtxo,
      guardState: state,
      window: await window(),
      signers: [agent.keyHash],
      to: attacker.address,
      amount: 10n * ADA,
    });
    await rejectedBy(buildWith(provider, agent, parts), s.guardHash);
  }, 120_000);

  it("blocks a clock jump through a wide validity range", async () => {
    const now = await chainNowMs();
    const from = Math.floor(now / 1000) * 1000 - 20_000;
    const { parts } = payParts(s, {
      walletUtxo: wallet,
      settingsUtxo,
      guardState: state,
      window: { validFrom: from, validUntil: from + 3_600_000 },
      signers: [agent.keyHash],
      to: payee.address,
      amount: 1n * ADA,
    });
    await rejectedBy(buildWith(provider, agent, parts), s.guardHash);
  }, 120_000);

  it("blocks smurfing past the rolling cap unless the approver co-signs", async () => {
    // Spend the remaining headroom in sub-cap chunks, as an attacker would.
    const chunk = 30n * ADA;
    for (;;) {
      const left = headroom(state, cfg.cap, cfg.buckets, cfg.bucketMs, await chainNowMs());
      if (left < chunk + 5n * ADA) break;
      const { parts, next } = payParts(s, {
        walletUtxo: wallet,
        settingsUtxo,
        guardState: state,
        window: await window(),
        signers: [agent.keyHash],
        to: payee.address,
        amount: chunk,
      });
      await refreshWallet(await submit(agent, parts));
      state = next;
    }
    // One ADA past whatever headroom is left.
    const left = headroom(state, cfg.cap, cfg.buckets, cfg.bucketMs, await chainNowMs());
    const over = { to: payee.address, amount: left + ADA };
    const alone = payParts(s, {
      walletUtxo: wallet,
      settingsUtxo,
      guardState: state,
      window: await window(),
      signers: [agent.keyHash],
      ...over,
    });
    await rejectedBy(buildWith(provider, agent, alone.parts), s.guardHash);

    const escalated = payParts(s, {
      walletUtxo: wallet,
      settingsUtxo,
      guardState: state,
      window: await window(),
      signers: [agent.keyHash, approver.keyHash],
      ...over,
    });
    await refreshWallet(await submit(agent, escalated.parts, [approver]));
    state = escalated.next;
  }, 300_000);

  it("pays per call through a voucher channel, safely", async () => {
    const w = await window();
    const open = openChannelParts(s, {
      walletUtxo: wallet,
      settingsUtxo,
      guardState: state,
      window: w,
      signers: [agent.keyHash, approver.keyHash],
      payee: payee.keyHash,
      agentVk: cfg.agentVk,
      walletTokenName: WALLET_TOKEN,
      amount: 20n * ADA,
      timeout: w.validUntil + 45_000,
    });

    // Shadow channel: a second channel to the attacker in the same spend.
    const shadow: PartEntry[] = [
      ...open.parts,
      output({
        address: s.channelAddress,
        value: lovelace(5n * ADA),
        datum: {
          type: "inline",
          data: channelDatumToData({ ...open.datum, payee: attacker.keyHash }),
        },
      }),
    ];
    await rejectedBy(buildWith(provider, agent, shadow), s.guardHash);

    const openHash = await submit(agent, open.parts, [approver]);
    await refreshWallet(openHash);
    state = open.next;
    let channel = await scriptOutputOf(provider, openHash, s.channelAddress);
    let datum = open.datum;

    // The agent pays per call off-chain: 2 ADA, then 5 ADA cumulative.
    const v1 = signVoucher(voucherSeed, s.channelHash, datum.channelId, 2n * ADA);
    const v2 = signVoucher(voucherSeed, s.channelHash, datum.channelId, 5n * ADA);
    expect(v1.cumulative).toBe(2n * ADA);

    // A forged voucher (not the agent's key) is worthless.
    const forged = signVoucher(newAgentSeed(), s.channelHash, datum.channelId, 20n * ADA);
    await rejectedBy(
      buildWith(
        provider,
        payee,
        redeemVoucherParts(s, { channelUtxo: channel, datum, voucher: forged, payeeAddress: payee.address }),
      ),
      s.channelHash,
    );

    // The payee settles the latest voucher once.
    const redeemHash = await submit(
      payee,
      redeemVoucherParts(s, { channelUtxo: channel, datum, voucher: v2, payeeAddress: payee.address }),
    );
    channel = await scriptOutputOf(provider, redeemHash, s.channelAddress);
    datum = { ...datum, claimed: v2.cumulative };
    expect(lovelaceIn(channel)).toBe(15n * ADA);

    // Replaying the voucher that was just settled pays nothing more.
    await rejectedBy(
      buildWith(
        provider,
        payee,
        redeemVoucherParts(s, { channelUtxo: channel, datum, voucher: v2, payeeAddress: payee.address }),
      ),
      s.channelHash,
    );

    // Closing early is refused; after the timeout the remainder must return.
    const early = Math.floor((await chainNowMs()) / 1000) * 1000;
    await rejectedBy(
      buildWith(
        provider,
        attacker,
        closeChannelParts(s, { channelUtxo: channel, walletUtxo: wallet, guardState: state, validFrom: early }),
      ),
      s.channelHash,
    );

    await waitUntilChainTimeMs(datum.timeout + 2_000, 180_000);
    const at = Math.max(datum.timeout, Math.floor((await chainNowMs()) / 1000) * 1000 - 1_000);

    // Close diversion: the remainder sent to the attacker instead.
    const divert: PartEntry[] = [
      ...closeChannelParts(s, { channelUtxo: channel, walletUtxo: wallet, guardState: state, validFrom: at }).slice(0, 2),
      output({ address: attacker.address, value: lovelace(15n * ADA) }),
    ];
    await rejectedBy(buildWith(provider, attacker, divert), s.channelHash);

    const before = lovelaceIn(wallet);
    await refreshWallet(
      await submit(
        attacker,
        closeChannelParts(s, { channelUtxo: channel, walletUtxo: wallet, guardState: state, validFrom: at }),
      ),
    );
    expect(lovelaceIn(wallet)).toBe(before + 15n * ADA);
  }, 600_000);
});
