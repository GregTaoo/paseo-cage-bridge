import { execCommand } from "@getpaseo/plugin/server";
import type { BridgeConfig } from "../shared/bridge.js";
import { readConfig, saveConfig, resolveExecutable } from "./config.js";
import { cageJson } from "./cage-cli.js";
export { cageCall, cageJson, cageAccounts, decodeCageReply } from "./cage-cli.js";

export async function invokePaseo(args: unknown, cwd?: string, config?: BridgeConfig) {
  if (!Array.isArray(args) || !args.every((value) => typeof value === "string"))
    throw new Error("Paseo arguments must be an array of strings");
  const settings = config ?? (await readConfig());
  const executable = await resolveExecutable("paseo", settings.paseoExecutable);
  const result = await execCommand(executable, args, {
    cwd: cwd || settings.projectDirectory || undefined,
    timeout: 40000,
    maxBuffer: 2 * 1024 * 1024,
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    return result;
  }
}

export function createBridge(config = readConfig) {
  async function dispatch(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (method === "config.get") return config();
    if (method === "config.save") return saveConfig(params.config);
    if (method === "cage.status") {
      const settings = await config();
      const [status, tools] = await Promise.all([
        cageJson(settings, ["agent", "request", "GET", "/api/status"]),
        cageJson(settings, ["agent", "request", "GET", "/api/host-tools"]),
      ]);
      return {
        ready: status.ready === true,
        vmRunning: status.vm_running === true,
        hostToolsRunning: tools.running === true,
        paseoPluginLoaded:
          tools.plugins?.some(
            (plugin: any) => plugin.name === "paseo-bridge" && plugin.loaded === true,
          ) ?? false,
      };
    }
    throw new Error(`Unknown bridge method: ${method}`);
  }
  return { dispatch };
}
