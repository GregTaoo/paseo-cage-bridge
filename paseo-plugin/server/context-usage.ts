import type { ProviderUsage, ProviderMetric } from "@getpaseo/plugin/server/provider";
import { formatContextTokens } from "../shared/context-tokens.js";

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const capacity = (value: unknown): value is number => count(value) && value > 0;

/** Current context is one API request, never the sum of all requests in a turn. */
export class ContextUsage {
  used?: number;
  max?: number;
  private input?: {
    input_tokens: number;
    cache_read_input_tokens: number;
    cache_creation_input_tokens: number;
  };
  private output = 0;
  private model?: string;
  beginTurn() {
    this.input = undefined;
    this.output = 0;
  }
  restore(value: ProviderUsage | undefined) {
    if (count(value?.contextWindowUsedTokens)) this.used = value.contextWindowUsedTokens;
    if (capacity(value?.contextWindowMaxTokens)) this.max = value.contextWindowMaxTokens;
  }
  private requestUsage(usage: any) {
    if (!count(usage?.input_tokens)) return;
    this.input = {
      input_tokens: usage.input_tokens,
      cache_read_input_tokens: count(usage.cache_read_input_tokens)
        ? usage.cache_read_input_tokens
        : 0,
      cache_creation_input_tokens: count(usage.cache_creation_input_tokens)
        ? usage.cache_creation_input_tokens
        : 0,
    };
    this.output = count(usage.output_tokens) ? usage.output_tokens : 0;
    this.used =
      this.input.input_tokens +
      this.input.cache_read_input_tokens +
      this.input.cache_creation_input_tokens +
      this.output;
  }
  receive(message: any) {
    if (message.type === "stream_event") {
      const event = message.event;
      if (event?.type === "message_start") {
        this.model = event.message?.model;
        this.requestUsage(event.message?.usage);
      } else if (event?.type === "message_delta" && this.input !== undefined) {
        for (const key of [
          "input_tokens",
          "cache_read_input_tokens",
          "cache_creation_input_tokens",
        ] as const) {
          if (count(event.usage?.[key])) this.input[key] = event.usage[key];
        }
        if (count(event.usage?.output_tokens)) this.output = event.usage.output_tokens;
        this.used =
          this.input.input_tokens +
          this.input.cache_read_input_tokens +
          this.input.cache_creation_input_tokens +
          this.output;
      }
    } else if (message.type === "assistant" && !message.parent_tool_use_id) {
      this.model = message.message?.model ?? this.model;
      this.requestUsage(message.message?.usage);
    } else if (message.type === "result") {
      // modelUsage may include earlier models. Use only the latest assistant's model.
      const window = this.model ? message.modelUsage?.[this.model]?.contextWindow : undefined;
      if (capacity(window)) this.max = window;
    } else if (message.type === "system" && message.subtype === "compact_boundary") {
      this.input = undefined;
      this.output = 0;
      // pre_tokens describes the discarded context, not the compacted context.
      this.used = count(message.compact_metadata?.post_tokens)
        ? message.compact_metadata.post_tokens
        : undefined;
    }
  }
  native(value: any): ProviderMetric[] {
    if (!count(value?.totalTokens) || !capacity(value?.rawMaxTokens ?? value?.maxTokens))
      throw new Error("Cage returned no current context usage");
    this.used = value.totalTokens;
    this.max = value.rawMaxTokens ?? value.maxTokens;
    const categories: ProviderMetric[] = Array.isArray(value.categories)
      ? value.categories
          .filter((category: any) => typeof category?.name === "string" && count(category.tokens))
          .map((category: any) => ({
            label: category.name,
            value: `${category.tokens.toLocaleString("en-US")} tokens`,
          }))
      : [];
    return categories;
  }
  usage(): ProviderUsage {
    return {
      ...(this.used !== undefined ? { contextWindowUsedTokens: this.used } : {}),
      ...(this.max !== undefined ? { contextWindowMaxTokens: this.max } : {}),
    };
  }
  metrics(categories: readonly ProviderMetric[] = []): ProviderMetric[] {
    const value = formatContextTokens(this.used, this.max);
    return [
      ...(value ? [{ label: "Context", value }] : []),
      ...categories.filter((metric) => metric.label !== "Context"),
    ];
  }
}

/** Never expose MCP config headers or unredacted bearer credentials in notices. */
export function mcpConnectionSummary(value: any) {
  const servers = Array.isArray(value?.mcpServers)
    ? value.mcpServers
    : Array.isArray(value?.mcp_servers)
      ? value.mcp_servers
      : [];
  return servers
    .filter((server: any) => server?.name === "computer")
    .map((server: any) => ({
      name: "computer",
      status: String(server.status ?? "unknown"),
      ...(typeof server.error === "string"
        ? {
            error: server.error.replace(/Bearer\s+[^\s"']+/giu, "Bearer [redacted]").slice(0, 1500),
          }
        : {}),
    }));
}
