import { homedir } from "node:os";
import { dirname, join, delimiter, isAbsolute } from "node:path";
import { access, mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { execCommand } from "@getpaseo/plugin/server";
import { configSchema, type BridgeConfig } from "../shared/bridge.js";

export function stateDirectory(env = process.env, platform = process.platform, home = homedir()) {
  if (env.PASEO_CAGE_BRIDGE_HOME) {
    if (!isAbsolute(env.PASEO_CAGE_BRIDGE_HOME))
      throw new Error("PASEO_CAGE_BRIDGE_HOME must be absolute");
    return env.PASEO_CAGE_BRIDGE_HOME;
  }
  const base =
    platform === "win32"
      ? env.LOCALAPPDATA || join(home, "AppData", "Local")
      : platform === "darwin"
        ? join(home, "Library", "Application Support")
        : env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(base, "paseo-cage-bridge");
}
export const configPath = () => join(stateDirectory(), "config.json");
export async function atomicJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}
export async function readConfig(): Promise<BridgeConfig> {
  try {
    return configSchema.parse(JSON.parse(await readFile(configPath(), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return configSchema.parse({});
    throw error;
  }
}
export async function saveConfig(input: unknown) {
  const config = configSchema.parse(input);
  await atomicJson(configPath(), config);
  return config;
}
async function existing(path: string) {
  try {
    await access(path);
    return path;
  } catch {
    return undefined;
  }
}
async function onPath(names: string[]) {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean))
    for (const name of names) {
      for (const ext of process.platform === "win32" && !/\.(exe|cmd|bat)$/i.test(name)
        ? [".exe", ".cmd", ".bat", ""]
        : [""]) {
        const found = await existing(join(dir.replace(/^"|"$/g, ""), name + ext));
        if (found) return found;
      }
    }
}
export async function resolveExecutable(kind: "cage" | "paseo", override = "") {
  if (override) {
    const found = isAbsolute(override) ? await existing(override) : await onPath([override]);
    if (!found) throw new Error(`Configured ${kind} executable was not found: ${override}`);
    return found;
  }
  const found = await onPath(kind === "cage" ? ["cage", "claude-cage"] : ["paseo"]);
  if (found) return found;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    if (kind === "cage") {
      // Cage's supported install record also covers custom drive/directory installs.
      try {
        const result = await execCommand(
          "reg.exe",
          [
            "query",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ClaudeCage",
            "/v",
            "InstallLocation",
          ],
          { timeout: 5000 },
        );
        const location = result.stdout.match(/InstallLocation\s+REG_\w+\s+(.+)/i)?.[1]?.trim();
        if (location) candidates.push(join(location, "resources", "cage.exe"));
      } catch {
        /* PATH and standard installation locations remain available. */
      }
    }
    for (const base of [
      process.env.ProgramFiles,
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
    ].filter(Boolean) as string[]) {
      candidates.push(
        kind === "cage"
          ? join(base, "Cage", "resources", "cage.exe")
          : join(base, "Paseo", "resources", "bin", "paseo.cmd"),
      );
    }
  } else if (process.platform === "darwin") {
    for (const base of ["/Applications", join(homedir(), "Applications")])
      candidates.push(
        kind === "cage"
          ? join(base, "Cage.app", "Contents", "Resources", "cage")
          : join(base, "Paseo.app", "Contents", "Resources", "bin", "paseo"),
      );
  }
  for (const candidate of candidates) {
    const path = await existing(candidate);
    if (path) return path;
  }
  throw new Error(
    `${kind} was not found. Set its executable path in Paseo's Cage Bridge settings.`,
  );
}
