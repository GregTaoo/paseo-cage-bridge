import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  bridgeRpc,
  configSchema,
  connectionStatusSchema,
  type BridgeConfig,
} from "../shared/bridge.js";

export function BridgeSettings({ theme, layout }: PluginSurfaceProps) {
  const rpc = useRpc(bridgeRpc);
  const config = useQuery({
    queryKey: ["claude-cage", "config"],
    queryFn: async () => configSchema.parse(await rpc({ method: "config.get" })),
  });
  const [draft, setDraft] = useState<BridgeConfig>(configSchema.parse({}));
  useEffect(() => {
    if (config.data) setDraft(config.data);
  }, [config.data]);
  const save = useMutation({
    mutationFn: (values: BridgeConfig) =>
      rpc({ method: "config.save", params: { config: values } }),
    onSuccess: () => config.refetch(),
  });
  const connection = useQuery({
    queryKey: ["claude-cage", "connection"],
    queryFn: async () => connectionStatusSchema.parse(await rpc({ method: "cage.status" })),
    enabled: false,
    retry: false,
  });
  const colors = theme.colors;
  const text = { color: colors.foreground, fontSize: 14, lineHeight: 21 };
  const muted = { ...text, color: colors.foregroundMuted };
  const button = (label: string, busy: boolean, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={{
        minHeight: 44,
        justifyContent: "center",
        paddingHorizontal: 14,
        borderRadius: 6,
        backgroundColor: colors.surface2,
        opacity: busy ? 0.5 : 1,
      }}
    >
      <Text style={text}>{label}</Text>
    </Pressable>
  );
  const error = config.error || save.error || connection.error;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 20 }}
    >
      <View style={{ gap: 8 }}>
        <Text accessibilityRole="header" style={{ ...text, fontSize: 22, fontWeight: "600" }}>
          Claude Cage
        </Text>
        <Text style={muted}>
          Use Paseo's conversation controls for models, permissions, context and quota. Manage
          plugins, sign-in and networking in Cage.
        </Text>
      </View>
      {error ? (
        <Text accessibilityLiveRegion="polite" selectable style={text}>
          {String(error)}
        </Text>
      ) : null}
      <View style={{ gap: 12 }}>
        <Text style={muted}>
          Leave paths empty for automatic discovery. Changes apply when a session next opens.
        </Text>
        {(
          [
            ["cageExecutable", "Cage executable"],
            ["paseoExecutable", "Paseo executable"],
            ["accountId", "Cage account ID (optional)"],
            ["projectDirectory", "Default working directory (optional)"],
          ] as const
        ).map(([key, label]) => (
          <View key={key} style={{ gap: 6 }}>
            <Text style={text}>{label}</Text>
            <TextInput
              accessibilityLabel={label}
              editable={!config.isPending && !save.isPending}
              value={draft[key]}
              onChangeText={(value) => setDraft({ ...draft, [key]: value })}
              placeholder="Automatic"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                color: colors.foreground,
                backgroundColor: colors.surface1,
                borderRadius: 6,
                padding: 12,
                minHeight: 44,
                fontSize: 14,
              }}
            />
          </View>
        ))}
        <Text style={muted}>
          An empty account ID lets Cage choose the account. An explicit ID pins new sessions to that
          existing Cage account.
        </Text>
        {button(
          save.isPending ? "Saving…" : "Save settings",
          save.isPending || config.isPending,
          () => save.mutate(draft),
        )}
        {save.isSuccess ? (
          <Text accessibilityLiveRegion="polite" style={muted}>
            Settings saved.
          </Text>
        ) : null}
      </View>
      <View style={{ gap: 8 }}>
        {button(
          connection.isFetching ? "Checking…" : "Check connection",
          connection.isFetching,
          () => {
            void connection.refetch();
          },
        )}
        {connection.data ? (
          <Text accessibilityLiveRegion="polite" style={muted}>
            {`VM: ${connection.data.vmRunning ? "running" : "stopped"}\nCage: ${connection.data.ready ? "ready" : "not ready"}\nHost tools: ${connection.data.hostToolsRunning ? "running" : "unavailable"}\nPaseo plugin: ${connection.data.paseoPluginLoaded ? "loaded" : "unavailable"}`}
          </Text>
        ) : null}
      </View>
    </ScrollView>
  );
}
