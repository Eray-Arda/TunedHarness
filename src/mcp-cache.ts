#!/usr/bin/env node
// Caching MCP proxy: sits in front of a real stdio MCP server, answers repeated tool calls from
// the shared on-disk cache, and starts the real server lazily only when it must.
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { toolTtlHours, type McpCacheConfig } from "./config.js";
import { releaseLock, removeStaleLock, tryAcquireLock } from "./lock.js";
import {
  DESCRIPTION_TTL_HOURS,
  descriptionKey,
  lockPath,
  normaliseArgs,
  readFresh,
  recordStat,
  resultKey,
  writeEntry,
  type DescriptionEntry,
  type ResultEntry,
} from "./mcp-cache-store.js";

/** JSON config file passed with `--config`; written by `buildHelperLaunch`. */
export interface McpCacheProxyConfig {
  server: string;
  cacheDir: string;
  cache: McpCacheConfig;
  waitMs?: number;
  pollMs?: number;
}

interface UpstreamSpec {
  command: string;
  args: string[];
}

const DEFAULT_WAIT_MS = 60_000;
const DEFAULT_POLL_MS = 200;
const UPSTREAM_TIMEOUT_MS = 120_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function logLine(kind: "hit" | "miss" | "wait-hit" | "bypass", tool: string, key: string): void {
  process.stderr.write(`${kind} ${tool} ${key.slice(0, 8)}\n`);
}

function errorResult(e: unknown): CallToolResult {
  const text = e instanceof Error ? e.message : String(e);
  return { content: [{ type: "text", text }], isError: true };
}

/** Pass the proxy's full environment to the upstream child (minus undefined entries). */
function childEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function parseArgs(argv: string[]): { configPath: string; upstream: UpstreamSpec } {
  let configPath: string | undefined;
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      i++;
      break;
    }
    if (arg === "--config") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--config requires a file path");
      configPath = value;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!configPath) throw new Error("missing --config <file>");
  if (i >= argv.length) throw new Error("missing upstream command after --");
  return {
    configPath,
    upstream: { command: argv[i], args: argv.slice(i + 1) },
  };
}

function loadConfig(file: string): McpCacheProxyConfig {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<McpCacheProxyConfig> | null;
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.server !== "string" ||
    typeof raw.cacheDir !== "string" ||
    typeof raw.cache !== "object" ||
    raw.cache === null ||
    typeof raw.cache.ttlHours !== "number"
  ) {
    throw new Error(`invalid proxy config in ${file}`);
  }
  return {
    server: raw.server,
    cacheDir: raw.cacheDir,
    cache: {
      ttlHours: raw.cache.ttlHours,
      tools: raw.cache.tools ?? {},
      ignoreCaseArgs: raw.cache.ignoreCaseArgs ?? [],
    },
    waitMs: raw.waitMs,
    pollMs: raw.pollMs,
  };
}

class CacheProxy {
  private readonly serverName: string;
  private readonly cacheDir: string;
  private readonly cache: McpCacheConfig;
  private readonly waitMs: number;
  private readonly pollMs: number;
  private readonly upstreamSpec: UpstreamSpec;
  private readonly descKey: string;
  private upstream: Client | undefined;
  private upstreamStart: Promise<Client> | undefined;
  private upstreamDescription: DescriptionEntry | undefined;
  private closing = false;

  constructor(config: McpCacheProxyConfig, upstream: UpstreamSpec) {
    this.serverName = config.server;
    this.cacheDir = config.cacheDir;
    this.cache = config.cache;
    this.waitMs = Math.max(0, config.waitMs ?? DEFAULT_WAIT_MS);
    this.pollMs = Math.max(1, config.pollMs ?? DEFAULT_POLL_MS);
    this.upstreamSpec = upstream;
    this.descKey = descriptionKey(upstream);
  }

  /** Return the stored description, starting the real server once if none is fresh on disk. */
  async ensureDescription(): Promise<DescriptionEntry> {
    const fresh = readFresh<DescriptionEntry>(this.cacheDir, this.descKey);
    if (fresh && fresh.kind === "description") return fresh;
    await this.ensureUpstream();
    const again = readFresh<DescriptionEntry>(this.cacheDir, this.descKey);
    if (again && again.kind === "description") return again;
    if (this.upstreamDescription) return this.upstreamDescription;
    throw new Error("upstream server description is unavailable");
  }

  private ensureUpstream(): Promise<Client> {
    if (this.upstream) return Promise.resolve(this.upstream);
    if (!this.upstreamStart) this.upstreamStart = this.startUpstream();
    return this.upstreamStart;
  }

  private async startUpstream(): Promise<Client> {
    const transport = new StdioClientTransport({
      command: this.upstreamSpec.command,
      args: this.upstreamSpec.args,
      env: childEnv(process.env),
      stderr: "inherit",
    });
    const client = new Client({ name: "harness-mcp-cache", version: "0.1.0" });
    await client.connect(transport);

    const version = client.getServerVersion();
    const serverInfo = {
      name: version?.name ?? "upstream",
      version: version?.version ?? "0.0.0",
    };
    const instructions = client.getInstructions();
    const tools: unknown[] = [];
    let cursor: string | undefined;
    do {
      const listed = await client.listTools(cursor === undefined ? undefined : { cursor });
      tools.push(...listed.tools);
      cursor = listed.nextCursor;
    } while (cursor);

    const now = Date.now();
    const entry: DescriptionEntry = {
      kind: "description",
      server: this.serverName,
      storedAt: now,
      expiresAt: now + DESCRIPTION_TTL_HOURS * 3_600_000,
      serverInfo,
      ...(instructions !== undefined ? { instructions } : {}),
      tools,
    };
    writeEntry(this.cacheDir, this.descKey, entry);
    this.upstreamDescription = entry;
    this.upstream = client;
    return client;
  }

  async handleCall(tool: string, rawArgs: Record<string, unknown>): Promise<CallToolResult> {
    const args = rawArgs ?? {};
    const ttlHours = toolTtlHours(this.cache, tool);
    const normalisedArgs = normaliseArgs(args, this.cache.ignoreCaseArgs);
    const key = resultKey(this.upstreamSpec, tool, normalisedArgs);

    if (ttlHours === 0) {
      logLine("bypass", tool, key);
      return (await this.callUpstream(tool, args)).result;
    }

    const initial = this.readResult(key);
    if (initial) {
      logLine("hit", tool, key);
      recordStat(this.cacheDir, "hit");
      return initial.result as CallToolResult;
    }

    const lockFile = lockPath(this.cacheDir, key);
    mkdirSync(dirname(lockFile), { recursive: true });
    const deadline = Date.now() + this.waitMs;
    for (;;) {
      if (tryAcquireLock(lockFile)) {
        try {
          const fresh = this.readResult(key);
          if (fresh) {
            logLine("wait-hit", tool, key);
            recordStat(this.cacheDir, "hit");
            return fresh.result as CallToolResult;
          }
          return await this.miss(tool, normalisedArgs, args, key, ttlHours);
        } finally {
          releaseLock(lockFile);
        }
      }
      if (removeStaleLock(lockFile)) continue;

      const fresh = this.readResult(key);
      if (fresh) {
        logLine("wait-hit", tool, key);
        recordStat(this.cacheDir, "hit");
        return fresh.result as CallToolResult;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return await this.miss(tool, normalisedArgs, args, key, ttlHours);
      }
      await sleep(Math.min(this.pollMs, remaining));
    }
  }

  private readResult(key: string): ResultEntry | undefined {
    const entry = readFresh<ResultEntry>(this.cacheDir, key);
    if (!entry || entry.kind !== "result") return undefined;
    return entry;
  }

  private async miss(
    tool: string,
    normalisedArgs: Record<string, unknown>,
    rawArgs: Record<string, unknown>,
    key: string,
    ttlHours: number,
  ): Promise<CallToolResult> {
    const call = await this.callUpstream(tool, rawArgs);
    if (call.storable) {
      const now = Date.now();
      const entry: ResultEntry = {
        kind: "result",
        server: this.serverName,
        tool,
        args: normalisedArgs,
        storedAt: now,
        expiresAt: now + ttlHours * 3_600_000,
        result: call.result,
      };
      try {
        writeEntry(this.cacheDir, key, entry);
        recordStat(this.cacheDir, "miss");
      } catch (e) {
        process.stderr.write(
          `mcp-cache: failed to store result: ${e instanceof Error ? e.message : String(e)}\n`,
        );
      }
    }
    logLine("miss", tool, key);
    return call.result;
  }

  private async callUpstream(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<{ result: CallToolResult; storable: boolean }> {
    let client: Client;
    try {
      client = await this.ensureUpstream();
    } catch (e) {
      return { result: errorResult(e), storable: false };
    }
    try {
      const result = (await client.callTool(
        { name: tool, arguments: args },
        undefined,
        { timeout: UPSTREAM_TIMEOUT_MS },
      )) as CallToolResult;
      return { result, storable: result.isError !== true };
    } catch (e) {
      return { result: errorResult(e), storable: false };
    }
  }

  async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    try {
      if (!this.upstream && this.upstreamStart) {
        await Promise.race([this.upstreamStart.catch(() => undefined), sleep(1000)]);
      }
      const client = this.upstream;
      this.upstream = undefined;
      if (client) {
        await Promise.race([client.close().catch(() => undefined), sleep(2000)]);
      }
    } finally {
      process.exit(0);
    }
  }
}

async function main(): Promise<void> {
  const { configPath, upstream } = parseArgs(process.argv.slice(2));
  const config = loadConfig(configPath);
  const proxy = new CacheProxy(config, upstream);
  const description = await proxy.ensureDescription();

  const server = new Server(description.serverInfo, {
    capabilities: { tools: { listChanged: false } },
    ...(description.instructions !== undefined ? { instructions: description.instructions } : {}),
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: description.tools as Tool[],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    proxy.handleCall(
      request.params.name,
      (request.params.arguments ?? {}) as Record<string, unknown>,
    ),
  );
  server.onclose = () => {
    void proxy.shutdown();
  };
  process.stdin.on("end", () => {
    void proxy.shutdown();
  });
  process.stdin.on("close", () => {
    void proxy.shutdown();
  });
  process.on("SIGTERM", () => {
    void proxy.shutdown();
  });
  process.on("SIGINT", () => {
    void proxy.shutdown();
  });

  await server.connect(new StdioServerTransport());
}

function isEntry(): boolean {
  try {
    return (
      !!process.argv[1] &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((e) => {
    process.stderr.write(`mcp-cache: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
