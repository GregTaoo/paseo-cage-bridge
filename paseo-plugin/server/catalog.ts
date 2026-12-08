import type {
  ProviderCatalog,
  ProviderModel,
  ProviderCommand,
} from "@getpaseo/plugin/server/provider";
import { callCagePlugin } from "./cage-plugin-client.js";
import { readConfig } from "./config.js";

const modeLabels: Record<string, string> = {
  acceptEdits: "Accept edits",
  auto: "Auto",
  bypassPermissions: "Bypass permissions",
  manual: "Manual",
  dontAsk: "Don't ask",
  plan: "Plan",
};
export function catalogFromMetadata(metadata: any): ProviderCatalog {
  if (!Array.isArray(metadata?.models) || !metadata.models.length)
    throw new Error(
      "The Cage plugin returned no model catalog; no substitute aliases were generated",
    );
  if (
    !Array.isArray(metadata.permissionModes) ||
    !metadata.permissionModes.length ||
    !metadata.permissionModes.every((id: unknown) => typeof id === "string")
  )
    throw new Error("The Cage plugin returned no permission-mode catalog");
  const modes = (metadata.permissionModes as string[]).map((id) => ({
    id,
    label: modeLabels[id] || id,
    ...(id === "bypassPermissions" || id === "dontAsk" ? { isUnattended: true } : {}),
  }));
  const models: ProviderModel[] = metadata.models.map((model: any) => {
    if (typeof model.value !== "string" || typeof model.displayName !== "string")
      throw new Error("The runtime returned an unsupported model record");
    const efforts = Array.isArray(model.supportedEffortLevels)
      ? (model.supportedEffortLevels.filter(
          (effort: unknown) => typeof effort === "string",
        ) as string[])
      : [];
    return {
      id: model.value,
      label: model.displayName,
      description: model.description,
      ...(efforts.length ? { thinkingOptions: efforts.map((id) => ({ id, label: id })) } : {}),
      metadata: { runtime: model },
    };
  });
  return {
    models,
    modes,
    ...(models.some((model) => model.id === "default") ? { defaultModel: "default" } : {}),
    ...(modes.some((mode) => mode.id === "manual") ? { defaultMode: "manual" } : {}),
  };
}
export function commandsFromMetadata(metadata: any): ProviderCommand[] {
  return Array.isArray(metadata?.commands)
    ? metadata.commands
        .filter((value: any) => typeof value?.name === "string" && /^[\w:.-]+$/u.test(value.name))
        .map((value: any) => ({
          name: value.name,
          description: typeof value.description === "string" ? value.description : value.name,
          ...(typeof value.argumentHint === "string" ? { argumentHint: value.argumentHint } : {}),
          ...(value.kind === "skill" ? { kind: "skill" as const } : {}),
        }))
    : [];
}
const cache = new Map<
  string,
  { until: number; catalog: ProviderCatalog & { commands: ProviderCommand[] } }
>();
export async function loadCatalog(cwd?: string) {
  const config = await readConfig();
  const key = JSON.stringify([
    config.cageExecutable,
    config.accountId,
    cwd ?? config.projectDirectory,
  ]);
  const known = cache.get(key);
  if (known && known.until > Date.now()) return known.catalog;
  const metadata = await callCagePlugin("bridge_models", {
    ...(cwd ? { cwd } : {}),
    ...(config.accountId ? { accountId: config.accountId } : {}),
  });
  const catalog = { ...catalogFromMetadata(metadata), commands: commandsFromMetadata(metadata) };
  if (cache.size > 32) cache.clear();
  cache.set(key, { until: Date.now() + 5 * 60000, catalog });
  return catalog;
}
