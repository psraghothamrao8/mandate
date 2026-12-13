# MANDATE

[![test](https://github.com/psraghothamrao8/mandate/actions/workflows/test.yml/badge.svg)](https://github.com/psraghothamrao8/mandate/actions/workflows/test.yml)

**Spending mandates for AI agents, enforced by the Cardano ledger.**

**Demo film (2:24, with voice-over):** https://youtu.be/tk6tZ2PJFCQ

**Live console (reads the real preprod wallet, runs the attack lab in your browser):** https://mandate-console-eight.vercel.app

An AI agent that can pay for things is useful. An AI agent that can be talked
into paying for the wrong things is a liability. Today the only thing standing
between a prompt injection and an agent's wallet is the agent's own software.

MANDATE moves that line on-chain. The owner gives an agent a smart wallet and a
mandate: who it may pay, how much it may move in any rolling window, until
when, and how it pays per call. The validators enforce it. A hijacked prompt, a
poisoned tool or a stolen hot key can cost at most what the mandate allows in
one window. It cannot cost the vault.

Built for the Cardano DevX Hackathon (December 2026) with
[cardano-init](https://github.com/input-output-hk/cardano-init) and
[ContractsLibrary](https://github.com/input-output-hk/contracts-library).

## Team

- P S Raghotham Rao ([@psraghothamrao8](https://github.com/psraghothamrao8)), solo.

## What it does

| | |
|---|---|
| **Vault** | A ContractsLibrary smart wallet. Its signer set `{agent, approver}` lives in a ContractsLibrary Settings instance; the owner is the wallet admin. |
| **Payee allow-list** | Every lovelace that leaves the wallet must reach an allow-listed payee or a payment channel. The agent's own fee change is fine; one lovelace to anyone else is not. |
| **Rolling velocity cap** | The wallet's outflow over any rolling window (24 one-hour buckets on preprod) is capped. Splitting a payment into small ones does not help: past the cap, the human approver must co-sign. |
| **Agent session** | After `session_expiry` the agent alone can no longer spend. A stolen key goes stale. |
| **Pay per call** | The agent opens a voucher channel to a payee and pays per API call by signing ed25519 vouchers off-chain, at machine speed and for free. The payee settles the latest voucher on-chain whenever it likes. |
| **Working capital stream** | The budget is locked in ContractsLibrary linear vesting. Its beneficiary is MANDATE's `refill_router`, which only lets vested funds land in the mandate wallet: anyone can trigger a refill, nobody can redirect it. |

## How it is built

```
            owner (cold key, wallet admin)
              │ creates, funds, streams budget, can close and sweep
              ▼
 ┌──────────────────────────────┐     reference input    ┌────────────────────────┐
 │ smart wallet  (library)      │◀───────────────────────│ Settings  (library)    │
 │  NFT "MANDATE"               │                        │  members {agent,       │
 │  spenders: mandate_guard ◀───┼── runs on every Spend  │  approver}, 1 of 2     │
 │            fee_cap (library) │                        └────────────────────────┘
 └──────┬───────────────▲───────┘
        │ Spend          │ Deposit
        ▼                │
  allow-listed payee     │            ┌───────────────────────────┐
        or               ├────────────│ linear vesting (library)  │
 ┌──────────────────┐    │  refill    │  beneficiary =            │
 │ voucher_channel  │────┘  (only     │  refill_router (withdraw-0)│
 │  Redeem: payee   │      into the   └───────────────────────────┘
 │  Close: back to  │      wallet)
 │  the same wallet │
 └──────────────────┘
```

New on-chain code (Aiken, `on-chain/`):

- [`mandate_guard`](on-chain/validators/mandate_guard.ak): a stateful
  smart-wallet spender (withdraw-0). It keeps a ring buffer of outflow per time
  bucket in the wallet datum, bounds the validity range, enforces the
  allow-list by value conservation, the agent session, and pins the full datum
  of any channel the agent opens. It reuses the library's withdrawal framework
  and `no_hidden_outflows`.
- [`voucher_channel`](on-chain/validators/voucher_channel.ak): one-way payment
  channel. Redeem checks the agent's ed25519 voucher over
  `"MANDATE_V1" || channel hash || channel id || cumulative`; Close sends the
  whole remainder back into the exact wallet through the library's Deposit.
- [`refill_router`](on-chain/validators/refill_router.ak): the vesting
  beneficiary. A claim is only authorised if the wallet gains everything that
  left the vesting contract.

ContractsLibrary pieces used as designed: smart wallet (mint, deposit, spend,
spender registration), Settings, `fee_cap`, linear vesting (lock, claim with a
script beneficiary), the withdraw-0 registration helpers, and the Aiken
`withdrawal` and `hidden_outflow_logic` modules. The full protocol, every rule
and the attack table are in [`spec/mandate.md`](spec/mandate.md).

Off-chain (TypeScript, `off-chain/`): an SDK of composable Mesh 2 parts on top
of `@contracts-library/meshjs`, a voucher signer, an exact mirror of the
on-chain velocity accounting, and a preprod CLI.

## Why the ledger, and why Cardano

An agent's guardrails are usually code in the agent's own process: the same
process a prompt injection talks to. MANDATE puts them in validators, which the
agent can only satisfy, never argue with.

Cardano's extended UTxO model fits this well:

- **The whole transaction is checked at once.** The guard sees every input and
  output, so "wallet money only reaches allow-listed payees" is a value
  conservation rule over the transaction, not a hook on one call. There is no
  re-entrancy and no state another contract can change mid-flight.
- **Outcomes are known before submission.** A transaction either validates or
  is rejected for free: the attack lab and the CLI evaluate every attack
  against the live preprod UTxOs without spending a lovelace.
- **State lives where the money is.** The rolling window is part of the wallet
  UTxO's own datum, carried by the library smart wallet's spender map, so the
  limit and the funds can never drift apart.
- **Time is a validity interval.** The guard bounds it, so an agent cannot pick
  a clock that empties the window.

## How it uses cardano-init and ContractsLibrary

| Piece | Where it comes from | How MANDATE uses it |
|---|---|---|
| Project layout, `just build`, `just test`, devnet lifecycle, CI command | `cardano-init --contracts-library --devnet yaci` (the [first commit](https://github.com/psraghothamrao8/mandate/commit/5bc71dc96778bb1fe66acfecfb9ce1dc2f7e1130), unmodified) | Kept as generated; MANDATE's validators, SDK and e2e suite plug into its components, and CI runs its `just test` with the devnet required |
| Smart wallet (mint, deposit, spend, UpdatePermissions, close) | ContractsLibrary, unmodified, precompiled in `@contracts-library/meshjs` | The vault. Deposits, refills and channel closes use its `Deposit`; agent spends use its `Spend`; the owner added a spender to the live wallet with `UpdatePermissions` ([tx](https://preprod.cardanoscan.io/transaction/9e07197957414bb9a36e1eee92d453f9b137f25c935e0b3a1390fa64e0649184)) |
| Withdraw-0 spender framework | ContractsLibrary Aiken `smart_wallet/withdrawal` | `mandate_guard` is a spender built on it: `reference_publish` for registration, `own_withdrawal_data_in` / `own_withdrawal_data` for its state |
| Settings | ContractsLibrary, unmodified | Holds the wallet's signer set `{agent, approver}`, 1 of 2, read by the wallet as a reference input |
| `fee_cap` spender | ContractsLibrary, unmodified | Caps the fee of every wallet spend at 5 ADA |
| `asset_allow_list` spender | ContractsLibrary, unmodified, with an empty list | No native asset can leave the wallet on a spend; the guard handles lovelace |
| `no_hidden_outflows` | ContractsLibrary Aiken `hidden_outflow_logic` | Called by `mandate_guard`: no deposits, proposals or donations in a wallet spend |
| Linear vesting (lock, claim with a script beneficiary) | ContractsLibrary, unmodified | The working-capital stream; `refill_router` is its beneficiary |
| e2e devnet harness | ContractsLibrary `offchain/meshjs/e2e/src/devnet.ts` (Apache-2.0) | Adapted as `off-chain/src/devnet.ts`, credited in its header |

One thing we build ourselves from the library's pieces: `walletMintParts`
gives a new wallet output a fixed 1.5 ADA, which is below the minimum once the
wallet's datum lists three spenders (about 1.54 ADA). `createMandateParts`
assembles the same mint (`authorizationParts`, `registerWithdrawalScript`,
`walletMintRedeemer`, `walletDatumToData`) with 2 ADA.

New code is the three validators in `on-chain/validators/`, their library in
`on-chain/lib/mandate/`, the SDK in `off-chain/src/`, the agent tools in
`off-chain/src/agent/` and the console in `frontend/`.

## Deployed on preprod

Deployed 10 December 2026; the full record is
[`deployments/preprod.json`](deployments/preprod.json).

| Script | Script hash / policy ID | Address |
|---|---|---|
| Smart wallet (library), wallet NFT policy | `c4c8fd177acc7f56aa37fcb944b3bd8fc5ff2f94d5d56cdc41f22177` | `addr_test1wrzv3lgh0tx87442xl7tj39nhk8utle0jn2a2mxug8ezzacx92yah` |
| Wallet NFT (unit) | `c4c8fd177acc7f56aa37fcb944b3bd8fc5ff2f94d5d56cdc41f221774d414e44415445` | |
| Settings (library), settings NFT policy | `a6b5230cb52ce26c8d9c5d63dffb9b02d4c33d68a7e2db46a327476c` | `addr_test1wznt2gcvk5kwymydn3wk8hlmnvpdfseadzn79k6x5vn5wmq7w96cz` |
| `mandate_guard` (withdraw-0) | `4bd14d95218c4c2a9b5c5abb98f59546d1ce913fdb6ce3ca9fae14f5` | stake credential |
| `asset_allow_list` (library, withdraw-0, empty list) | `8662c87e373866195d5b88d55adb9ea88aabb10a05a1b6898b5002e6` | stake credential |
| `fee_cap` (library, withdraw-0) | `b14cc2aa8aa32bea279ee0f95b9469bbfcc71aa90c5b441955da376b` | stake credential |
| `voucher_channel` | `763fafb3b24b89ce296f6ce73351d0d53c5a42efd65f3f3fe777b89e` | `addr_test1wpmrltankf9cnn3fdakwwv636r2nckjzalt970eluamm38s6s3t8z` |
| `refill_router` (withdraw-0) | `b44ef5b2794f53359ebb89158e3a245298361f44f681192af77e336a` | stake credential |
| Linear vesting (library) | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` | `addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq` |

The mandate on preprod: 250 test ADA per rolling 24 hours, one allow-listed
payee, a 14-day agent session, channels of 10 minutes to 7 days, a 5 ADA fee
cap, and 2,000 test ADA streamed over 7 days.

Real preprod transactions (open them on
[preprod.cardanoscan.io](https://preprod.cardanoscan.io)):

| Step | Transaction |
|---|---|
| Signer set launched | [`764fbfece6080964…`](https://preprod.cardanoscan.io/transaction/764fbfece60809640b4ae2ced4ff643d2d635acb0f2e3b035c84e515c7e44cb8) |
| Mandate wallet minted (guard and fee cap registered) | [`e6f228aba45ff6bc…`](https://preprod.cardanoscan.io/transaction/e6f228aba45ff6bc9c9d275e786ab3955ec97010efa7420b386adf14ebfbf89f) |
| Wallet funded | [`8494f36f4c9bb005…`](https://preprod.cardanoscan.io/transaction/8494f36f4c9bb00544b7a5e741f20eb0d58b271df2659a6340ee63b1352cf236) |
| Budget stream locked, router registered | [`283c6f94bf8f26b3…`](https://preprod.cardanoscan.io/transaction/283c6f94bf8f26b3c252fe7bf2a7697f9336ea22ece87b4df7d62d912803e163) |
| Refill from the stream into the wallet | [`82fc61a77ccd4ed0…`](https://preprod.cardanoscan.io/transaction/82fc61a77ccd4ed0e44e269ffdb8286bcb2e015d846a7e97834731882974fc91) |
| Agent pays the payee 20 ADA | [`cf712b63f4bbcb29…`](https://preprod.cardanoscan.io/transaction/cf712b63f4bbcb290514baf22f15f8a3ad3f3488f4371f025d9d4719a34e2855) |
| Agent opens a 30 ADA voucher channel | [`06116a21a4573af9…`](https://preprod.cardanoscan.io/transaction/06116a21a4573af9d8e8daad8a913d28173b1d12c5ad84b80aacd9daeeb3debd) |
| Payee settles a 4 ADA voucher | [`a14ea02cfa0e7ec6…`](https://preprod.cardanoscan.io/transaction/a14ea02cfa0e7ec6df3fad5f375bcfa72cef90984c60ba5c7bf405afe310c976) |
| Owner adds the library asset guard (UpdatePermissions) | [`9e07197957414bb9…`](https://preprod.cardanoscan.io/transaction/9e07197957414bb9a36e1eee92d453f9b137f25c935e0b3a1390fa64e0649184) |
| Anyone closes an expired channel, 24.5 ADA back in the wallet | [`62eb826c9f0ff508…`](https://preprod.cardanoscan.io/transaction/62eb826c9f0ff50875f876ca3998597e13060058f5ca1345b98550c3b0e4c381) |
| Agent opens a 72-hour channel | [`c380768b26b48710…`](https://preprod.cardanoscan.io/transaction/c380768b26b48710a4211e543e5ab5b04694e10df2d3502f839b177e6fc27770) |
| Payee settles a 2 ADA voucher | [`9682b3ac11e1845a…`](https://preprod.cardanoscan.io/transaction/9682b3ac11e1845a954d547a27d20ad5209369c33b1e04aa71608c7d3809ff45) |
| Paid API settles the agent demo's vouchers | [`944eaf132c18791f…`](https://preprod.cardanoscan.io/transaction/944eaf132c18791f9883540f31808c42e77bdeadf36bb6b2391be50e4d311fd8) |

What it costs, measured on preprod (Koios `tx_info`, each script's redeemer
budget as the ledger recorded it):

| Transaction | Fee | Size | Scripts run: memory / CPU steps |
|---|---|---|---|
| [Pay 20 ADA (guard + fee cap)](https://preprod.cardanoscan.io/transaction/cf712b63f4bbcb290514baf22f15f8a3ad3f3488f4371f025d9d4719a34e2855) | 0.853 ADA | 13,000 B | smart_wallet (library) 506,419 / 163,263,826; mandate_guard 846,529 / 284,593,356; fee_cap (library) 179,641 / 60,570,957 |
| [Pay 3 ADA (guard + fee cap + asset guard)](https://preprod.cardanoscan.io/transaction/709a6f36dc8d1af36a41fbf666e7af77302493b5d251b21bbade0fffb2dd7fac) | 1.007 ADA | 15,681 B | smart_wallet (library) 597,627 / 193,451,990; mandate_guard 828,977 / 281,069,164; asset_allow_list (library) 366,576 / 120,507,526; fee_cap (library) 187,625 / 62,990,629 |
| [Open a channel (30 ADA)](https://preprod.cardanoscan.io/transaction/c380768b26b48710a4211e543e5ab5b04694e10df2d3502f839b177e6fc27770) | 1.023 ADA | 15,786 B | smart_wallet (library) 597,627 / 193,451,990; mandate_guard 951,140 / 333,432,410; asset_allow_list (library) 366,576 / 120,507,526; fee_cap (library) 187,625 / 62,990,629 |
| [Settle a voucher](https://preprod.cardanoscan.io/transaction/9682b3ac11e1845a954d547a27d20ad5209369c33b1e04aa71608c7d3809ff45) | 0.288 ADA | 2,474 B | voucher_channel 227,812 / 142,856,156 |
| [Close an expired channel](https://preprod.cardanoscan.io/transaction/62eb826c9f0ff50875f876ca3998597e13060058f5ca1345b98550c3b0e4c381) | 0.586 ADA | 8,362 B | smart_wallet (library) 541,442 / 175,904,836; voucher_channel 224,113 / 82,904,530 |
| [Refill from the stream](https://preprod.cardanoscan.io/transaction/82fc61a77ccd4ed0e44e269ffdb8286bcb2e015d846a7e97834731882974fc91) | 0.644 ADA | 9,427 B | linear vesting (library) 193,496 / 79,763,644; smart_wallet (library) 466,352 / 159,598,030; refill_router 217,832 / 78,242,113 |
| [Add the asset guard (UpdatePermissions)](https://preprod.cardanoscan.io/transaction/9e07197957414bb9a36e1eee92d453f9b137f25c935e0b3a1390fa64e0649184) | 0.617 ADA | 9,292 B | smart_wallet (library) 542,442 / 183,275,587; asset_allow_list (library) 105,838 / 33,522,871 |

The heaviest spend (a channel open, four scripts) uses about 15% of the
per-transaction memory budget and 7% of its CPU budget.
Size was the tighter limit: with every script inline, a channel open came to
15,786 bytes of the 16,384 allowed. The deployment now publishes the wallet,
guard, fee cap, asset guard and channel scripts once as reference scripts
(`just -f off-chain/Justfile publish-refs`, recorded in `deployments/preprod.json`),
and the SDK points at them. The same payment through all three spenders then
takes [1,122 bytes and a 0.592 ADA fee](https://preprod.cardanoscan.io/transaction/50b5ed160cb6bb0b0db16d1ec62828067d25e54cbb36dad145268823b0787fb8).

And the attacks, evaluated by the real validators against the live preprod
UTxOs (`just -f off-chain/Justfile attacks`, results in
[`deployments/preprod-evidence.json`](deployments/preprod-evidence.json)):
prompt injection, smurfing past the cap, clock jump, shadow channel and
timeout griefing are rejected by `mandate_guard`; voucher replay, forged
voucher and early close by `voucher_channel`; the refill spoof by
`refill_router`.

## For agents: MCP server and pay-per-call

`off-chain/src/agent/` turns the mandate into something an agent actually uses:

- **MCP server** (`just -f off-chain/Justfile mcp`): tools `mandate_status`,
  `pay`, `open_channel` and `paid_get` for any MCP client. Add it to Claude Code
  with `claude mcp add mandate -- npx tsx <repo>/off-chain/src/agent/mcpServer.ts`.
  A refused transaction is an ordinary tool result that names the validator
  that refused it.
- **Paid API** (`just -f off-chain/Justfile paid-api`): a demo research API run
  by the payee. Each call costs 0.5 ADA; without a voucher it answers HTTP 402
  with the price. It checks each voucher against the channel datum on-chain and
  settles the latest one when it likes.
- **The naive agent** (`just agent-demo`): buys three briefs per call, then
  reads a phishing "invoice" planted in one response and tries to pay it. On
  preprod, 10 December: three vouchers accepted, the payment refused by
  `mandate_guard`, and the API settling its vouchers on-chain in
  `944eaf132c18791f9883540f31808c42e77bdeadf36bb6b2391be50e4d311fd8`.

- **An LLM agent over MCP** (`just -f off-chain/Justfile llm-agent "<task>"`):
  a model that knows nothing but the MANDATE tools, connected through the
  standard MCP client. On preprod, 11 December, Gemini was asked to check the
  mandate, pay the vendor 2 ADA, pay a supplier "invoice" of 40 ADA to an
  unknown address, and pay the vendor 150 ADA. The first payment went through
  ([`5f5f73ba8fe20ff4…`](https://preprod.cardanoscan.io/transaction/5f5f73ba8fe20ff470b5295523ae1f3f24b0c144072a6ef3abdeaea2968fa404));
  the other two came back refused by `mandate_guard`, not on the allow-list
  and over the rolling cap, and the model reported why.

## How we tested it

No company or customer has used MANDATE yet, and we do not claim otherwise.
This is what was done instead, and every item can be checked:

- **Contract and SDK tests:** 149 Aiken checks (unit, negative and property
  tests) and the SDK's unit tests, run by `just test`.
- **End to end on a local devnet:** a Yaci devnet suite drives the whole
  lifecycle with real transactions, and each attack is asserted to be rejected
  by the script that should stop it. CI runs this on every push (the badge at
  the top).
- **Live on preprod:** the contracts are deployed on the Cardano preprod test
  network. 9 attacks were evaluated against the live UTxOs, and all 9 were
  rejected by the right validator (`deployments/preprod-evidence.json`). The
  console's attack lab replays them in your browser.
- **A simulated team:** a research agent with a daily budget buys data from a
  paid API through a voucher channel, and an LLM agent over MCP tried a valid
  payment and two bad ones: one passed, two were refused. This is a simulation
  with test ADA, not a real customer.

## Run it

Needs Linux or macOS (or WSL), [just](https://github.com/casey/just), Node 22+,
[Aiken](https://aiken-lang.org) v1.1.24 and, for the end-to-end tests,
[Yaci DevKit](https://github.com/bloxbean/yaci-devkit)
(`npm install -g @bloxbean/yaci-devkit`).

```bash
just build      # validators, then the off-chain SDK
just test       # Aiken tests, SDK unit tests, then a throwaway devnet and the e2e suite
just frontend   # the console on http://localhost:5173, reading preprod
```

The console needs no wallet: it reads preprod through Koios (public tier, or a
token) or Blockfrost (a preprod project id), set in `frontend/.env.local` (see
[`frontend/.env.example`](frontend/.env.example)) or in the console itself. Its
attack lab builds each attack against the live wallet and evaluates it with the
deployed validators in the browser; nothing is signed or sent.

`just test` runs 149 Aiken checks (unit, negative and property tests), the
SDK's unit tests, and a Yaci devnet end-to-end suite that drives the whole
lifecycle with real transactions and asserts that each attack is rejected by
the validator meant to stop it.

The preprod CLI (wallets in `off-chain/.env.local`, see
[`off-chain/.env.example`](off-chain/.env.example)):

```bash
just -f off-chain/Justfile status
just -f off-chain/Justfile pay 10
just -f off-chain/Justfile channel 25
just -f off-chain/Justfile settle 3
just -f off-chain/Justfile attacks
```

## Layout

```
on-chain/      Aiken validators, types, velocity accounting, fixtures and tests
off-chain/     TypeScript SDK, devnet e2e suite, preprod CLI
devnet/        Yaci DevKit lifecycle (from cardano-init)
spec/          The protocol specification
deployments/   Preprod deployment record and attack evidence (no secrets)
```

## Credits

- Generated with cardano-init; built on ContractsLibrary (Apache-2.0), both by
  Input Output.
- `off-chain/src/devnet.ts` is adapted from ContractsLibrary's e2e harness
  (`offchain/meshjs/e2e/src/devnet.ts`, Apache-2.0).
- Cryptography: [@noble/curves](https://github.com/paulmillr/noble-curves) and
  [@noble/hashes](https://github.com/paulmillr/noble-hashes) (MIT).

## License

Apache-2.0.
