#!/usr/bin/env node
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { discoverMetadata } from "./metadata.js";
import { readConfig } from "./config.js";
import { cageAccounts, currentCageProject } from "./cage-cli.js";
import { invokePaseo } from "./core.js";
import { PaseoMcpClient } from "./paseo-mcp.js";
import { HostCommandManager } from "./host-command.js";

let paseoMcp: PaseoMcpClient | undefined;
let hostCommands: HostCommandManager | undefined;

const appOnly = { ui: { visibility: ["app"] } };
export async function readPaseoArguments(input: Record<string, unknown>) {
  let args = input.arguments ?? {};
  if (input.argsFile !== undefined) {
    if (input.arguments !== undefined) throw new Error("Provide arguments or argsFile, not both");
    if (typeof input.argsFile !== "string")
      throw new Error("argsFile must be an absolute shared file path");
    let path = input.argsFile;
    if (process.platform === "win32") path = path.replace(/^\/([a-zA-Z])\//, "$1:/");
    if (!isAbsolute(path)) throw new Error("argsFile must be absolute");
    const info = await stat(path);
    if (!info.isFile() || info.size > 1024 * 1024)
      throw new Error("Argument file must be a regular JSON file of at most 1 MiB");
    args = JSON.parse(await readFile(path, "utf8"));
  }
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new Error("Paseo tool arguments must be a JSON object");
  return args as Record<string, unknown>;
}
export const tools = [
  {
    name: "paseo_mcp_tools",
    description:
      "List native Paseo MCP tools and their exact input schemas for this session. The session identifier is provided in the conversation instructions.",
    inputSchema: {
      type: "object",
      properties: { session: { type: "string" } },
      required: ["session"],
      additionalProperties: false,
    },
  },
  {
    name: "paseo_mcp_call",
    description:
      "Call a native Paseo MCP tool using the session identifier, original tool name, and its schema-compatible arguments. Read paseo_mcp_tools first. Use argsFile for inputs too large for inline tool arguments.",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
        argsFile: { type: "string" },
      },
      required: ["session", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "paseo_cli",
    description:
      "Call the installed Paseo CLI using a separate argument array. Prefer --json for queries and --no-wait for long agent operations. Use its native terminal commands for interactive tasks.",
    inputSchema: {
      type: "object",
      properties: { args: { type: "array", items: { type: "string" } }, cwd: { type: "string" } },
      required: ["args"],
      additionalProperties: false,
    },
  },
  {
    name: "paseo_run_command",
    description:
      "Run a shell command in any accessible directory on this computer, returning combined output and exit code. Use commandFile for commands larger than 3500 bytes or containing special control characters.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run" },
        commandFile: {
          type: "string",
          description:
            "Absolute file path containing the command to run (mutually exclusive with command)",
        },
        dir: {
          type: "string",
          description:
            "Absolute directory to run in; defaults to the configured project directory or user home",
        },
        shell: {
          type: "string",
          description:
            "Optional shell name; omit or use default for the system shell (powershell on Windows, default login shell on Unix), or choose bash, sh, zsh on Unix or powershell, pwsh, bash, cmd on Windows",
        },
        background: {
          type: "boolean",
          description:
            "Return at once with a job id instead of waiting; use for builds, test suites, or long-running tasks, then read output with paseo_command_job",
        },
        timeout_seconds: {
          type: "number",
          description:
            "Stop the command after this many seconds; default 120 (max 1800) for foreground, default 1800 (max 21600) for background",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "paseo_command_job",
    description:
      "Read output so far and the state of a background command started with paseo_run_command, optionally waiting briefly for completion, reading incrementally from offset, or stopping it.",
    inputSchema: {
      type: "object",
      properties: {
        job: { type: "string", description: "The job id returned by paseo_run_command" },
        stop: { type: "boolean", description: "End the command if it is still running" },
        wait_seconds: {
          type: "number",
          description:
            "Wait up to this many seconds for the command to finish before answering (max 50)",
        },
        offset: {
          type: "number",
          description:
            "Byte offset to read new output incrementally from next_offset; omit or pass 0 for a summary snapshot",
        },
      },
      required: ["job"],
      additionalProperties: false,
    },
  },
  {
    name: "bridge_models",
    description: "Read reported model metadata without submitting a user prompt.",
    _meta: appOnly,
    inputSchema: {
      type: "object",
      properties: { cwd: { type: "string" }, accountId: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "bridge_accounts",
    description: "Read account quota snapshots including reset and observation times.",
    _meta: appOnly,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];
export async function handleMcp(message: any) {
  const { method, params = {}, id } = message;
  if (id === undefined) return undefined;
  try {
    let result: unknown;
    if (method === "initialize")
      result = {
        protocolVersion: params.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "paseo-cage-bridge", version: "0.9.1" },
      };
    else if (method === "ping") result = {};
    else if (method === "tools/list") result = { tools };
    else if (method === "tools/call") {
      try {
        const input = params.arguments ?? {};
        let data: unknown;
        if (params.name === "paseo_mcp_tools") {
          paseoMcp ??= new PaseoMcpClient();
          data = await paseoMcp.list(input.session);
        } else if (params.name === "paseo_mcp_call") {
          const args = await readPaseoArguments(input);
          paseoMcp ??= new PaseoMcpClient();
          return {
            jsonrpc: "2.0",
            id,
            result: await paseoMcp.call(input.session, input.tool, args),
          };
        } else if (params.name === "paseo_cli") data = await invokePaseo(input.args, input.cwd);
        else if (params.name === "paseo_run_command") {
          hostCommands ??= new HostCommandManager();
          data = await hostCommands.run(input);
        } else if (params.name === "paseo_command_job") {
          hostCommands ??= new HostCommandManager();
          data = await hostCommands.job(input);
        } else if (params.name === "bridge_models")
          data = await discoverMetadata(
            input.cwd || (await currentCageProject(await readConfig())),
            input.accountId,
          );
        else if (params.name === "bridge_accounts") data = await cageAccounts(await readConfig());
        else throw new Error("Unknown tool");
        result = { content: [{ type: "text", text: JSON.stringify(data) }] };
      } catch (error) {
        result = { isError: true, content: [{ type: "text", text: String(error) }] };
      }
    } else return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
    return { jsonrpc: "2.0", id, result };
  } catch (error) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: String(error) } };
  }
}
async function main() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const close = async () => {
    await Promise.allSettled([paseoMcp?.close(), hostCommands?.close()]);
    process.exit(0);
  };
  input.on("close", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });
  input.on("line", (line) => {
    void (async () => {
      try {
        const reply = await handleMcp(JSON.parse(line));
        if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
      } catch {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }) + "\n",
        );
      }
    })();
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
