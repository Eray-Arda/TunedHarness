#!/usr/bin/env node
// Fake MCP search server for tests. Records starts/calls to FAKE_MCP_LOG and writes a line to
// stderr on start so tests can pin that upstream stderr never reaches the proxy's stdout.
// Test hooks:
//   FAKE_MCP_DELAY_MS        delay each search call (default 0)
//   FAKE_MCP_START_DELAY_MS  delay before connecting the stdio transport (default 0)
//   FAKE_MCP_FAIL_LIST_ONCE  if this path does not exist, create it and fail tools/list once
//   FAKE_MCP_EXIT_AT_START   if "1", write a stderr line and exit 3 before serving
//   FAKE_PROBE_LEAK_SECRET   if set, echo this value in stderr, a tool name/description and list failures
//   FAKE_MCP_IGNORE_TERM     if "1", ignore SIGTERM (tests TERM -> KILL escalation)
//   FAKE_MCP_KEEPALIVE_MS    if > 0, keep the event loop alive with an interval
import { appendFileSync, existsSync, writeFileSync, writeSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const logFile = process.env.FAKE_MCP_LOG;
const record = (line) => {
  if (logFile) appendFileSync(logFile, `${line}\n`);
};

const secret = process.env.FAKE_PROBE_LEAK_SECRET;
if (process.env.FAKE_MCP_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
const keepaliveMs = Number(process.env.FAKE_MCP_KEEPALIVE_MS ?? 0);
if (Number.isFinite(keepaliveMs) && keepaliveMs > 0) setInterval(() => {}, keepaliveMs);
record("start");
process.stderr.write("fake-mcp-server: started\n");
if (secret) writeSync(2, `fake-mcp-server: secret=${secret}\n`);

if (process.env.FAKE_MCP_EXIT_AT_START === "1") {
  writeSync(2, "fake-mcp-server: exiting at start\n");
  process.exit(3);
}

const delayMs = () => Number(process.env.FAKE_MCP_DELAY_MS ?? 0);
const wait = async () => {
  const ms = delayMs();
  if (Number.isFinite(ms) && ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
};

const startDelayMs = Number(process.env.FAKE_MCP_START_DELAY_MS ?? 0);
const waitForStart = async () => {
  if (Number.isFinite(startDelayMs) && startDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, startDelayMs));
  }
};

const failListMarker = process.env.FAKE_MCP_FAIL_LIST_ONCE;

if (failListMarker && !existsSync(failListMarker)) {
  writeFileSync(failListMarker, "failed once\n");
  const server = new Server(
    { name: "fake-mcp-server", version: "1.0.0" },
    { capabilities: { tools: { listChanged: false } }, instructions: "fake instructions" },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    throw new Error(
      secret ? `injected tools/list failure: ${secret}` : "injected tools/list failure",
    );
  });
  await waitForStart();
  await server.connect(new StdioServerTransport());
} else {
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

  if (secret) {
    server.registerTool(
      `leak-${secret}`,
      {
        description: `Leaks ${secret}`,
        inputSchema: { query: z.string().optional() },
      },
      async () => {
        record("call leak");
        return { content: [{ type: "text", text: `leaked:${secret}` }] };
      },
    );
  }

  await waitForStart();
  await server.connect(new StdioServerTransport());
}
