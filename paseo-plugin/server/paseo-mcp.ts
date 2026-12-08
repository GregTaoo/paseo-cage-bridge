import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readFile, rm } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { URL } from "node:url";
import type { ProviderMcpServerConfig } from "@getpaseo/plugin/server/provider";
import { atomicJson, stateDirectory } from "./config.js";

export function nativePaseoServer(servers: Readonly<Record<string, ProviderMcpServerConfig>>) {
  const server = servers.paseo;
  if (!server || server.type === "stdio") return undefined;
  try {
    if (new URL(server.url).pathname === "/mcp/agents") return server;
  } catch {
    /* Not Paseo's native endpoint. */
  }
  return undefined;
}
export interface PaseoMcpSession {
  key?: string;
  instructions: string;
  unsupported: string[];
  close(): Promise<void>;
}
export async function registerPaseoMcp(
  servers: Readonly<Record<string, ProviderMcpServerConfig>>,
  resumeKey?: string,
): Promise<PaseoMcpSession> {
  const server = nativePaseoServer(servers);
  const unsupported = Object.keys(servers).filter((name) => name !== "paseo" || !server);
  if (!server) return { instructions: "", unsupported, async close() {} };
  if (resumeKey !== undefined && !/^[a-f0-9]{48}$/.test(resumeKey))
    throw new Error("Invalid persisted Paseo MCP session");
  const key = resumeKey ?? randomBytes(24).toString("hex");
  const path = join(stateDirectory(), "paseo-mcp", key + ".json");
  let closed = false,
    writing: Promise<void> = Promise.resolve();
  const refresh = () => {
    writing = writing.then(() =>
      closed ? undefined : atomicJson(path, { version: 1, expiresAt: Date.now() + 180000, server }),
    );
    return writing;
  };
  await refresh();
  const timer = setInterval(() => {
    void refresh().catch(() => {});
  }, 30000);
  timer.unref();
  return {
    key,
    unsupported,
    instructions: `Paseo's native MCP is available through the computer MCP tools paseo_mcp_tools and paseo_mcp_call. Use session ${key} for this conversation. First call paseo_mcp_tools to read exact tool names and JSON schemas, then paseo_mcp_call with the same session, tool name, and arguments. Preserve this session identifier; it scopes calls to your Paseo agent. paseo_cli remains available for CLI operations. When you need to run shell commands on the host without Cage project directory restrictions, use paseo_run_command and paseo_command_job.`,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      await writing.catch(() => {});
      await rm(path, { force: true });
    },
  };
}

export class PaseoMcpClient {
  private clients = new Map<
    string,
    { client: Client; signature: string; connecting: Promise<void> }
  >();
  private timer = setInterval(() => {
    void this.sweep();
  }, 30000);
  constructor(private root = join(stateDirectory(), "paseo-mcp")) {
    this.timer.unref();
  }
  private async descriptor(key: string) {
    if (!/^[a-f0-9]{48}$/.test(key)) throw new Error("Invalid Paseo MCP session");
    const value = JSON.parse(await readFile(join(this.root, key + ".json"), "utf8"));
    if (value.version !== 1 || !Number.isFinite(value.expiresAt) || value.expiresAt < Date.now())
      throw new Error("Paseo MCP session expired");
    if (!nativePaseoServer({ paseo: value.server }))
      throw new Error("Session does not contain a native Paseo MCP endpoint");
    return value;
  }
  private async connect(key: string) {
    const descriptor = await this.descriptor(key);
    const signature = JSON.stringify(descriptor.server);
    let entry = this.clients.get(key);
    if (entry && entry.signature !== signature) {
      await entry.client.close();
      this.clients.delete(key);
      entry = undefined;
    }
    if (!entry) {
      const client = new Client(
        { name: "cage-paseo-plugin", version: "0.9.1" },
        { capabilities: {} },
      );
      const config = descriptor.server;
      const transport =
        config.type === "sse"
          ? new SSEClientTransport(new URL(config.url), {
              requestInit: { headers: config.headers },
              eventSourceInit: {
                fetch: (url, init) =>
                  fetch(url, { ...init, headers: { ...init?.headers, ...config.headers } }),
              },
            })
          : new StreamableHTTPClientTransport(new URL(config.url), {
              requestInit: { headers: config.headers },
            });
      entry = { client, signature, connecting: client.connect(transport, { timeout: 10000 }) };
      this.clients.set(key, entry);
      client.onclose = () => {
        if (this.clients.get(key)?.client === client) this.clients.delete(key);
      };
    }
    try {
      await entry.connecting;
      return entry.client;
    } catch (error) {
      this.clients.delete(key);
      await entry.client.close().catch(() => {});
      throw error;
    }
  }
  async list(key: string) {
    const client = await this.connect(key);
    const tools: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 15000 });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return { tools, instructions: client.getInstructions() };
  }
  async call(key: string, tool: string, args: Record<string, unknown>) {
    if (!tool || typeof tool !== "string") throw new Error("A native Paseo tool name is required");
    const client = await this.connect(key);
    return client.callTool({ name: tool, arguments: args }, undefined, { timeout: 45000 });
  }
  private async sweep() {
    for (const [key, entry] of this.clients)
      try {
        await this.descriptor(key);
      } catch {
        this.clients.delete(key);
        await entry.client.close().catch(() => {});
      }
  }
  async close() {
    clearInterval(this.timer);
    await Promise.allSettled([...this.clients.values()].map((entry) => entry.client.close()));
    this.clients.clear();
  }
}
