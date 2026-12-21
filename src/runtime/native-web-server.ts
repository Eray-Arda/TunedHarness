import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fetchPublicWeb } from "./native-web.js";

const server = new McpServer({ name: "tuned_web", version: "1.0.0" });
server.registerTool("fetch", {
  description: "Fetch a public HTTP(S) page as bounded untrusted text. Private/local hosts and arbitrary ports are unavailable.",
  inputSchema: { url: z.string().url() },
}, async ({ url }, extra) => {
  try { return { content: [{ type: "text", text: await fetchPublicWeb(url, extra.signal) }] }; }
  catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
});
await server.connect(new StdioServerTransport());
