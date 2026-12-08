import { cageJson } from "./cage-cli.js";
import { readConfig } from "./config.js";
import type { CageAccount } from "./quota.js";

export async function callCagePluginResult(name: string, args: Record<string, unknown> = {}) {
  const result = await cageJson(
    await readConfig(),
    ["agent", "request", "POST", "/api/host-tools/call"],
    {
      plugin: "paseo-bridge",
      view: "integration",
      method: "tools/call",
      name,
      arguments: args,
    },
  );
  return result;
}
export async function callCagePlugin(name: string, args: Record<string, unknown> = {}) {
  const result = await callCagePluginResult(name, args);
  if (result.isError)
    throw new Error(
      result.content?.map((item: any) => item.text ?? "").join("\n") || "Plugin tool failed",
    );
  if (result.structuredContent) return result.structuredContent;
  const text = result.content
    ?.filter((item: any) => item.type === "text")
    .map((item: any) => item.text)
    .join("\n");
  if (!text) throw new Error("Plugin returned no structured result");
  return JSON.parse(text);
}
export async function pluginAccounts(): Promise<CageAccount[]> {
  const accounts = await callCagePlugin("bridge_accounts");
  if (!Array.isArray(accounts)) throw new Error("Plugin returned no account list");
  return accounts;
}
