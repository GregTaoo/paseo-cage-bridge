import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { BridgeConfig } from "../shared/bridge.js";
import { resolveExecutable } from "./config.js";
import type { CageAccount } from "./quota.js";

export async function cageCall(config: BridgeConfig, operation: string, input?: unknown) {
  return cageJson(
    config,
    ["agent", "call", operation, ...(input === undefined ? [] : ["--wait", "40s"])],
    input,
  );
}
export function decodeCageReply(reply: any) {
  if (reply.status !== "completed")
    throw new Error(reply.error?.message ?? JSON.stringify(reply.error ?? reply));
  if (reply.data && typeof reply.data.http_status === "number") {
    if (reply.data.http_status < 200 || reply.data.http_status >= 300)
      throw new Error(`Cage HTTP ${reply.data.http_status}: ${JSON.stringify(reply.data.body)}`);
    return reply.data.body;
  }
  return reply.data;
}
export async function cageJson(config: BridgeConfig, args: string[], input?: unknown) {
  const executable = await resolveExecutable("cage", config.cageExecutable);
  const child = spawnProcess(
    executable,
    [...args, ...(input === undefined ? [] : ["--input", "-"])],
    { stdio: "pipe", env: { ...process.env }, windowsHide: true },
  );
  child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.on("error", () => {});
  const timer = setTimeout(() => {
    void terminateProcess(child);
  }, 65000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  }).finally(() => clearTimeout(timer));
  if (code !== 0) throw new Error(stderr || stdout || `Cage exited ${code}`);
  return decodeCageReply(JSON.parse(stdout));
}
export async function cageAccounts(config: BridgeConfig): Promise<CageAccount[]> {
  const data = await cageCall(config, "claude-accounts.get");
  if (!Array.isArray(data.accounts)) throw new Error("Cage did not return an accounts array");
  return data.accounts;
}
export async function currentCageProject(config: BridgeConfig) {
  if (config.projectDirectory) return config.projectDirectory;
  const status = await cageJson(config, ["agent", "request", "GET", "/api/status"]);
  if (typeof status.workspace !== "string" || !status.workspace)
    throw new Error("Select or share a project before running a command");
  return status.workspace as string;
}
