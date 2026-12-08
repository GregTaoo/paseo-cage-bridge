// This is Cage-plugin functionality. Paseo consumes its MCP result and must not
// duplicate runtime discovery or maintain its own list of model aliases.
import { createInterface } from "node:readline";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { readConfig, resolveExecutable } from "./config.js";

export function permissionModesFromHelp(help: string) {
  const start = help.indexOf("--permission-mode");
  if (start < 0) throw new Error("Runtime help does not report permission modes");
  const section = help.slice(start).split(/\n {2}(?=--[a-z])/)[0];
  const choices = section.match(/\(choices:\s*([\s\S]*?)\)/)?.[1];
  if (!choices) throw new Error("Runtime help has no permission-mode choices");
  const values = [...choices.matchAll(/"([A-Za-z][A-Za-z0-9]*)"/g)].map((match) => match[1]);
  if (!values.length) throw new Error("Runtime reported no supported permission modes");
  return [...new Set(values)];
}

export function metadataFromFrame(frame: any, requestId: string) {
  if (frame.type !== "control_response" || frame.response?.request_id !== requestId)
    return undefined;
  if (frame.response.subtype !== "success")
    throw new Error(frame.response.error ?? "Runtime initialization was rejected");
  const result = frame.response.response;
  if (!result || typeof result !== "object")
    throw new Error("Runtime did not return initialization metadata");
  // Never forward account identities, credentials, or the whole initialization
  // response. Preserve model/command metadata without inventing missing fields.
  return {
    models: Array.isArray(result.models) ? result.models : null,
    commands: Array.isArray(result.commands) ? result.commands : null,
    model: typeof result.model === "string" ? result.model : null,
    capabilities:
      result.capabilities && typeof result.capabilities === "object" ? result.capabilities : null,
    reportedFields: Object.keys(result).filter(
      (key) => !/account|auth|token|secret|credential/i.test(key),
    ),
    userMessagesSent: 0,
  };
}

export async function discoverMetadata(project: string, accountId?: string) {
  if (!project) throw new Error("A project directory is required for metadata discovery");
  const config = await readConfig();
  const executable = await resolveExecutable("cage", config.cageExecutable);
  const account = accountId ?? config.accountId;
  const args = account ? ["account", "run", account, "--"] : ["claude"];
  const help = await execCommand(executable, [...args, "--help"], {
    cwd: project,
    env: { ...process.env },
    timeout: 15000,
  });
  const permissionModes = permissionModesFromHelp(help.stdout);
  args.push(
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--safe-mode",
    "--setting-sources",
    "user",
    "--disable-slash-commands",
    "--permission-mode",
    "manual",
    "--permission-prompts",
    "host",
    "--permission-prompt-tool",
    "stdio",
  );
  const child = spawnProcess(executable, args, {
    cwd: project,
    env: { ...process.env },
    stdio: "pipe",
    windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const requestId = "bridge-metadata-initialize";
  let stderr = "",
    timer: ReturnType<typeof setTimeout> | undefined;
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-8000);
  });
  try {
    const metadata = await new Promise<ReturnType<typeof metadataFromFrame>>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Cage metadata initialization timed out")), 45000);
      child.once("error", reject);
      child.stdin.once("error", reject);
      child.once("close", (code) =>
        reject(new Error(stderr || `Cage closed before returning metadata (${code})`)),
      );
      lines.on("line", (line) => {
        let frame: any;
        try {
          frame = JSON.parse(line);
        } catch {
          return;
        }
        try {
          const result = metadataFromFrame(frame, requestId);
          if (result) resolve(result);
        } catch (error) {
          reject(error);
        }
      });
      // The only outbound protocol frame. No user message, prompt, or tool call
      // is ever sent by discovery, including after a successful initialization.
      child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: requestId,
          request: { subtype: "initialize", hooks: {} },
        }) + "\n",
      );
    });
    if (!metadata) throw new Error("Runtime returned no metadata");
    return { ...metadata, permissionModes };
  } finally {
    if (timer) clearTimeout(timer);
    lines.close();
    child.stdin.end();
    // Cage owns the guest process lease and ends it when the client disconnects.
    await terminateProcess(child);
  }
}
