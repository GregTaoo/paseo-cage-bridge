import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { hashAccountKey } from "@getpaseo/plugin/server/usage";
import { bridgeRpc } from "./shared/bridge.js";
import { createBridge } from "./server/core.js";
import { pluginAccounts } from "./server/cage-plugin-client.js";
import { readConfig } from "./server/config.js";
import { createCageProvider } from "./server/provider.js";
import { refreshCageUsage } from "./server/usage-refresh.js";
import { orchestrationInstructions } from "./server/skills.js";

export default function contribute(server: PluginServerContext) {
  const bridge = createBridge();
  server.handle(bridgeRpc, ({ method, params }) => bridge.dispatch(method, params));
  server.registerProvider(createCageProvider());
  const inputSchema = z.object({ accountId: z.string() }).strict();
  server.registerUsageSource({
    id: "claude-cage-quota",
    label: "Claude Cage",
    providers: ["claude-cage"],
    input: inputSchema,
    async discover(scope) {
      // Cage owns account selection and authentication. Session quota is only linked
      // when the exact Cage account is pinned; never guess which balanced login was used.
      if (scope.kind === "session") {
        if (scope.provider !== "claude-cage" || !scope.env.CAGE_BRIDGE_ACCOUNT_ID) return [];
      }
      const accounts = await pluginAccounts();
      return accounts
        .filter(
          (account) => scope.kind === "global" || account.id === scope.env.CAGE_BRIDGE_ACCOUNT_ID,
        )
        .map((account) => ({
          key: hashAccountKey(`claude-cage:${account.id}`),
          label: account.label || account.name || account.id,
          harness: "Claude Cage",
          provider: "claude-cage",
          input: { accountId: account.id },
        }));
    },
    async fetch(value) {
      const { accountId } = inputSchema.parse(value);
      return refreshCageUsage(accountId);
    },
  });
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.provider !== "claude-cage") return;
    const config = await readConfig();
    const daemon = await paseo.config.get();
    const instructions = await orchestrationInstructions(daemon.config.skills?.selection);
    return {
      ...request,
      env: { ...request.env, CAGE_BRIDGE_ACCOUNT_ID: config.accountId },
      appendSystemPrompt: [
        ...(request.appendSystemPrompt ?? []),
        ...(instructions ? [instructions] : []),
      ],
    };
  });
  // Paseo requires entry cleanup even when all resources are its registrations.
  return () => {};
}
