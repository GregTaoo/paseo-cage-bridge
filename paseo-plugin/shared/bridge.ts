import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const configSchema = z
  .object({
    cageExecutable: z.string().default(""),
    paseoExecutable: z.string().default(""),
    projectDirectory: z.string().default(""),
    accountId: z.string().default(""),
  })
  .strict();
export type BridgeConfig = z.infer<typeof configSchema>;
export const connectionStatusSchema = z.object({
  ready: z.boolean(),
  vmRunning: z.boolean(),
  hostToolsRunning: z.boolean(),
  paseoPluginLoaded: z.boolean(),
});
export const bridgeRpc = defineRpc({
  name: "bridge.call",
  input: z.object({
    method: z.enum(["config.get", "config.save", "cage.status"]),
    params: z.record(z.string(), z.unknown()).default({}),
  }),
  output: z.unknown(),
});
