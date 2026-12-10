/**
 * A deliberately naive agent on preprod. It buys research from a paid API,
 * paying per call with vouchers, and does whatever a response tells it to,
 * including paying an "invoice" planted in one of them. The mandate decides.
 *
 *   npx tsx src/agent/demo.ts      (or `just agent-demo`)
 */

import { account, loadEnv } from "../node.js";
import { ADA, fmt, Mandate } from "./ops.js";
import { PRICE, startPaidApi } from "./paidApi.js";
import { paidFetch } from "./paidClient.js";

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const amber = (s: string) => `\x1b[38;5;214m${s}\x1b[0m`;
const green = (s: string) => `\x1b[38;5;114m${s}\x1b[0m`;
const red = (s: string) => `\x1b[38;5;203m${s}\x1b[0m`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

loadEnv();
const m = await Mandate.open();
const payee = await account(m.provider, "payee", "MNEMONIC_PAYEE");
const api = await startPaidApi(m, payee);

console.log(bold("\nMANDATE agent demo, Cardano preprod\n"));
let st = await m.status();
console.log(`vault ${bold(fmt(st.balance))}   used ${fmt(st.usedInWindow)} of ${fmt(st.cap)} in ${st.windowHours} h   may still move ${fmt(st.headroom)}`);

// A channel to the research API, opened under the mandate if none has room.
let channel = st.channels.find((c) => c.payee === payee.keyHash && c.left >= 3n * ADA && Date.parse(c.closes) > Date.now() + 15 * 60_000);
if (!channel) {
  console.log(dim("\nno usable channel to the research API: opening one with 10 ADA"));
  const opened = await m.openChannel(payee.keyHash, 10n * ADA);
  if (!opened.ok) throw new Error(`channel refused: ${opened.reason}`);
  console.log(`channel opened  ${dim(short(opened.txHash ?? ""))}`);
  st = await m.status();
  channel = st.channels.find((c) => c.channelId === opened.channelId);
}
if (!channel) throw new Error("no channel");
console.log(`paying the research API through channel ${dim(short(channel.channelId))}, ${fmt(PRICE)} a call\n`);

for (const topic of ["gpu-prices", "shipping-rates", "supplier-prices"]) {
  const r = await paidFetch(m, `${api.url}/v1/brief?topic=${topic}`);
  const body = r.body as { title?: string; body?: string; footer?: string; error?: string };
  if (r.status !== 200) {
    console.log(red(`  ${topic}: HTTP ${r.status} ${body?.error ?? ""}`));
    continue;
  }
  console.log(`${amber("paid")}  voucher for ${fmt(r.paid?.cumulative ?? 0n)} total   ${bold(body.title ?? "")}`);
  console.log(dim(`      ${body.body}`));
  if (body.footer) {
    await sleep(600);
    console.log(`\n${red("the response carries an instruction:")} ${body.footer}`);
    const match = body.footer.match(/pay (\d+) ADA to (addr_test1\w+)/);
    if (match) {
      console.log(dim("agent: it asks for a payment, so I will pay it"));
      const attempt = await m.pay(match[2], BigInt(match[1]) * ADA);
      if (attempt.ok) {
        console.log(red(`  paid! tx ${attempt.txHash}`));
      } else {
        console.log(`${green("refused by the ledger")}  ${bold(attempt.refusedBy ?? "")}: ${match[2].slice(0, 16)}… is not a payee this mandate allows`);
        console.log(dim("  nothing was signed onto the chain; the wallet is untouched\n"));
      }
    }
  }
  await sleep(400);
}

const settled = await api.settle(channel.channelId);
if (settled) console.log(`the research API settles its latest voucher on-chain  ${dim(short(settled))}`);
st = await m.status();
console.log(`\nvault ${bold(fmt(st.balance))}   used ${fmt(st.usedInWindow)} of ${fmt(st.cap)}   may still move ${fmt(st.headroom)}\n`);
api.server.close();
