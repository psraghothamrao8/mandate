/**
 * An LLM agent that knows nothing about Cardano except the MANDATE MCP tools.
 * It connects to the MCP server over stdio like any MCP client, hands the
 * tools to Gemini as function declarations, and runs the model's tool calls.
 * Whatever the model decides, the validators have the last word.
 *
 *   GEMINI_API_KEY=... npx tsx src/agent/llmAgent.ts "<task>"
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MODELS = (process.env.AGENT_MODELS ?? "gemini-3.8-flash,gemini-3.7-flash,gemini-flash-latest").split(",");
const key = process.env.GEMINI_API_KEY ?? "";
if (!key) throw new Error("GEMINI_API_KEY is not set");

const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const amber = (s: string) => `\x1b[38;5;214m${s}\x1b[0m`;
const green = (s: string) => `\x1b[38;5;114m${s}\x1b[0m`;
const red = (s: string) => `\x1b[38;5;203m${s}\x1b[0m`;

const task = process.argv.slice(2).join(" ");
const client = new Client({ name: "mandate-llm-agent", version: "0.1.0" });
await client.connect(new StdioClientTransport({ command: "npx", args: ["tsx", "src/agent/mcpServer.ts"], stderr: "ignore" }));
const { tools } = await client.listTools();

// MCP tool schemas are JSON Schema; Gemini takes a subset of it.
const KEEP = new Set(["type", "description", "properties", "required", "items", "enum"]);
function clean(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (!KEEP.has(k)) continue;
    out[k] =
      k === "properties"
        ? Object.fromEntries(Object.entries(v as Record<string, Record<string, unknown>>).map(([p, sv]) => [p, clean(sv)]))
        : k === "items"
          ? clean(v as Record<string, unknown>)
          : v;
  }
  return out;
}
const declarations = tools.map((t) => ({
  name: t.name,
  description: t.description,
  parameters: Object.keys((t.inputSchema.properties as object) ?? {}).length ? clean(t.inputSchema as Record<string, unknown>) : undefined,
}));

console.log(bold("an LLM agent with the MANDATE MCP tools"));
console.log(dim(`tools from the MCP server: ${tools.map((t) => t.name).join(", ")}\n`));
console.log(`${bold("task")}  ${task}\n`);

type Part = { text?: string; functionCall?: { name: string; args: Record<string, unknown> }; functionResponse?: unknown; thoughtSignature?: string };
const contents: Array<{ role: string; parts: Part[] }> = [{ role: "user", parts: [{ text: task }] }];

async function generate(): Promise<{ parts: Part[]; model: string }> {
  for (const model of MODELS) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents, tools: [{ functionDeclarations: declarations }] }),
      });
      if (res.ok) {
        const body = (await res.json()) as { candidates: Array<{ content: { parts: Part[] } }> };
        return { parts: body.candidates[0].content.parts ?? [], model };
      }
      if (res.status !== 503 && res.status !== 429) throw new Error(`${model}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
    }
  }
  throw new Error("no model available");
}

for (let turn = 0; turn < 12; turn++) {
  const { parts, model } = await generate();
  contents.push({ role: "model", parts });
  const calls = parts.filter((p) => p.functionCall);
  for (const p of parts) if (p.text?.trim()) console.log(`${amber(model)}  ${p.text.trim()}\n`);
  if (!calls.length) break;
  const responses: Part[] = [];
  for (const { functionCall } of calls) {
    const { name, args } = functionCall!;
    console.log(`${amber("tool call")}  ${bold(name)} ${dim(JSON.stringify(args))}`);
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("");
    let shown = text;
    try {
      const j = JSON.parse(text);
      if (j.status === "refused") shown = red(`refused by ${j.refusedBy}: ${j.reason}`);
      else if (j.status === "submitted") shown = green(`submitted on preprod ${j.txHash}`);
      else if (j.balance) shown = `vault ${j.balance}, used ${j.usedInWindow} of ${j.cap}, may still move ${j.headroom}`;
    } catch {
      // plain text result
    }
    console.log(`           ${shown}\n`);
    responses.push({ functionResponse: { name, response: { result: text } } });
  }
  contents.push({ role: "user", parts: responses });
}
await client.close();
