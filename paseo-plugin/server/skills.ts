import { homedir } from "node:os";
import { join } from "node:path";
import { readFile, readdir } from "node:fs/promises";

type Selection = { mode: "all" } | { mode: "custom"; skills: string[] };

/** Read only Paseo-managed skills; unrelated personal skills are never exported. */
export async function orchestrationInstructions(
  selection: Selection = { mode: "all" },
  roots = [
    join(homedir(), ".agents", "skills"),
    join(homedir(), ".claude", "skills"),
    join(homedir(), ".gemini", "config", "skills"),
  ],
) {
  const skills = new Map<string, { path: string; description: string }>();
  const selected = selection.mode === "custom" ? new Set(selection.skills) : undefined;
  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || skills.has(entry.name) || (selected && !selected.has(entry.name)))
        continue;
      const directory = join(root, entry.name);
      let marker;
      try {
        marker = JSON.parse(await readFile(join(directory, ".paseo-managed-files.json"), "utf8"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (marker.version !== 1 || !marker.files?.["SKILL.md"]) continue;
      const path = join(directory, "SKILL.md");
      const content = await readFile(path, "utf8");
      const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---/u)?.[1];
      const description = header?.match(
        /^description:[ \t]*(.*)(?:\r?\n((?:[ \t]+[^\r\n]*\r?\n?)*))?/mu,
      );
      const value = description?.[1]?.trim();
      const text =
        value === ">" || value === "|" || value === ">-" || value === "|-"
          ? description?.[2]?.trim().replace(/\s+/gu, " ")
          : value?.replace(/^(['"])(.*)\1$/u, "$2");
      skills.set(entry.name, {
        path,
        description: text || `Read when the user requests the ${entry.name} skill.`,
      });
    }
  }
  if (selected)
    for (const name of selected) {
      if (!skills.has(name))
        throw new Error(
          `Selected Paseo skill is not installed on the host: ${name}. Install it through Paseo Settings > Skills.`,
        );
    }
  if (!skills.size) return "";
  return [
    "Available Paseo orchestration skills selected in the host's Paseo settings follow below. When the user names a skill or its description matches the task, first read its complete SKILL.md using Cage's computer MCP paseo_run_command on the HOST (or run_command if unavailable), then follow it. Resolve referenced files relative to the host skill directory and read them on the host as needed. Listing a skill does not authorize creating or messaging agents.",
    "These skills originate on the host. The VM need not have a paseo executable: translate `paseo <arguments>` into the computer MCP tool paseo_cli with an args array, excluding the leading paseo. Use paseo_mcp_tools and paseo_mcp_call for the native Paseo MCP tool names mentioned in these skills. Host file paths refer to the host, not the VM.",
    ...[...skills]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([name, skill]) =>
          `--- Paseo skill: ${name} ---\nTrigger: ${skill.description}\nHost SKILL.md: ${JSON.stringify(skill.path)}`,
      ),
  ].join("\n\n");
}
