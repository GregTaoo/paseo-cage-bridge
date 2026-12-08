import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BridgeSettings } from "./client/settings.js";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "bridge-settings",
    title: "Claude Cage",
    icon: "Cable",
    Component: BridgeSettings,
  });
  return () => {};
}
