#!/usr/bin/env node
// Fake MCP search server for tests. Records starts/calls to FAKE_MCP_LOG and writes a line to
// stderr on start so tests can pin that upstream stderr never reaches the proxy's stdout.
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const logFile = process.env.FAKE_MCP_LOG;
const record = (line) => {
  if (logFile) appendFileSync(logFile, `${line}\n`);
};

record("start");
process.stderr.write("fake-mcp-server: started\n");

const delayMs = () => Number(process.env.FAKE_MCP_DELAY_MS ?? 0);
const wait = async () => {
  const ms = delayMs();
  if (Number.isFinite(ms) && ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
};

const server = new McpServer(
  { name: "fake-mcp-server", version: "1.0.0" },
  { instructions: "fake instructions" },
);

server.registerTool(
  "search",
  {
    description: "Fake search",
    inputSchema: { query: z.string(), count: z.number().optional() },
  },
  async (args) => {
    record(`call search ${JSON.stringify(args)}`);
    await wait();
    const count = args.count ?? 0;
    const secret = process.env.FAKE_MCP_SECRET ? "env" : "noenv";
    return { content: [{ type: "text", text: `result:${args.query}:${count}:${secret}` }] };
  },
);

server.registerTool(
  "fail",
  {
    description: "Fake failing search",
    inputSchema: { query: z.string() },
  },
  async (args) => {
    record(`call fail ${JSON.stringify(args)}`);
    throw new Error("HTTP 429 rate limited");
  },
);

server.registerTool(
  "empty",
  {
    description: "Fake empty search",
    inputSchema: { query: z.string() },
  },
  async (args) => {
    record(`call empty ${JSON.stringify(args)}`);
    return { content: [{ type: "text", text: "No web results found" }], isError: true };
  },
);

server.registerTool(
  "summarize",
  {
    description: "Fake summarizer",
    inputSchema: { key: z.string() },
  },
  async (args) => {
    record(`call summarize ${JSON.stringify(args)}`);
    return { content: [{ type: "text", text: `summary:${args.key}` }] };
  },
);

await server.connect(new StdioServerTransport());
