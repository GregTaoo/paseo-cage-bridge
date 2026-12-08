import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { readFile, mkdir, access, writeFile } from "node:fs/promises";
import { atomicJson } from "./config.js";

export function cagePluginManifest(nodeExecutable: string, mcpEntry: string) {
  return {
    name: "paseo-bridge",
    displayName: "Paseo Bridge",
    version: "0.9.1",
    description: "Use native Paseo MCP tools and its command-line interface.",
    engines: { cage: ">=0.2.2" },
    kind: "host",
    permissions: ["commands", "files", "network"],
    categories: ["developer"],
    contributes: {
      mcpServers: [{ id: "paseo", command: [nodeExecutable, mcpEntry] }],
      views: [
        {
          id: "integration",
          title: "Paseo integration",
          entry: "view/index.html",
          server: "paseo",
        },
      ],
    },
  };
}
export async function installCagePlugin(options: { update?: boolean; cageConfig?: string } = {}) {
  const configuration = options.cageConfig || process.env.CLAUDE_CAGE_CONFIG;
  const profile = configuration ? dirname(resolve(configuration)) : join(homedir(), ".claude-cage");
  const target = join(profile, "plugins", "paseo-bridge");
  const entry = fileURLToPath(new URL("mcp.js", import.meta.url));
  if (!options.update) {
    try {
      await access(join(target, "plugin.json"));
      throw new Error(`Plugin already exists at ${target}; review it before using --update`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  } else {
    const previous = JSON.parse(await readFile(join(target, "plugin.json"), "utf8"));
    const installedEntry = previous.contributes?.mcpServers?.[0]?.command?.[1];
    const sameEntry =
      typeof installedEntry === "string" &&
      (process.platform === "win32"
        ? resolve(installedEntry).toLowerCase() === resolve(entry).toLowerCase()
        : resolve(installedEntry) === resolve(entry));
    if (previous.name !== "paseo-bridge" || !sameEntry)
      throw new Error("The installed plugin does not belong to this package");
    await atomicJson(join(target, `plugin.backup-${Date.now()}.json`), previous);
  }
  await mkdir(join(target, "view"), { recursive: true });
  await writeFile(
    join(target, "view", "index.html"),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><title>Paseo integration</title></head><body><h1>Paseo integration</h1><p>Manage sessions, models, and quota from Paseo.</p></body></html>',
  );
  await atomicJson(join(target, "plugin.json"), cagePluginManifest(process.execPath, entry));
  return { directory: target };
}
