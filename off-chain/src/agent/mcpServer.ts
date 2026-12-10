/**
 * MANDATE as an MCP server: any MCP-capable agent gets a wallet it can use,
 * held to its mandate by the validators. Tools:
 *
 *   mandate_status   balance, rolling-window use, headroom, channels
 *   pay              pay an address (only allow-listed payees will pass)
 *   open_channel     open a voucher channel to a payee
 *   paid_get         call a voucher-paid HTTP API, paying per call
 *
 * A refused transaction comes back as a normal tool result naming the
 * validator that refused it, so the agent can explain it, not retry it.
 *
 * Claude Code:  claude mcp add mandate -- npx tsx <repo>/off-chain/src/agent/mcpServer.ts
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { deserializeAddress } from "@meshsdk/core";
import { z } from "zod";

import { loadEnv } from "../node.js";
import { ADA, fmt, Mandate, type Outcome } from "./ops.js";
import { paidFetch } from "./paidClient.js";

loadEnv();
const m = await Mandate.open();
const server = new McpServer({ name: "mandate", version: "0.1.0" });

const text = (value: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? fmt(v) : v), 2),
    },
  ],
});

const outcome = (o: Outcome) =>
  text(
    o.ok
      ? { status: "submitted", txHash: o.txHash, explorer: `https://preprod.cardanoscan.io/transaction/${o.txHash}` }
      : { status: "refused", refusedBy: o.refusedBy ?? "the transaction builder", reason: o.reason },
  );

server.registerTool(
  "mandate_status",
  {
    title: "Mandate status",
    description: "The agent wallet's balance, how much it moved in the rolling window, what it may still spend alone, and its open payment channels.",
    inputSchema: {},
  },
  async () => text(await m.status()),
);

server.registerTool(
  "pay",
  {
    title: "Pay",
    description: "Pay ADA from the mandate wallet to a Cardano address. The ledger only accepts allow-listed payees and amounts within the rolling cap.",
    inputSchema: { to: z.string().describe("bech32 preprod address"), ada: z.number().positive() },
  },
  async ({ to, ada }) => outcome(await m.pay(to, BigInt(Math.round(ada * 1e6)))),
);

server.registerTool(
  "open_channel",
  {
    title: "Open payment channel",
    description: "Open a voucher channel from the wallet to an allow-listed payee, to pay it per call off-chain.",
    inputSchema: { payee: z.string().describe("the payee's bech32 address"), ada: z.number().positive(), hours: z.number().positive().max(168).default(2) },
  },
  async ({ payee, ada, hours }) =>
    outcome(await m.openChannel(deserializeAddress(payee).pubKeyHash, BigInt(Math.round(ada * 1e6)), hours)),
);

server.registerTool(
  "paid_get",
  {
    title: "Call a paid API",
    description: "GET a URL from an API that charges per call in MANDATE vouchers; pays from the open channel to that API's payee.",
    inputSchema: { url: z.string().url() },
  },
  async ({ url }) => text(await paidFetch(m, url)),
);

await server.connect(new StdioServerTransport());
export { ADA };
