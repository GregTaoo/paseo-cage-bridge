import type {
  ProviderTimelineItem,
  ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { randomUUID } from "node:crypto";
import { splitToolImages } from "./images.js";

export class CompactionStream {
  private pending?: string;
  private completed = new Set<string>();
  receive(message: any): ProviderTimelineItem | undefined {
    if (message.type !== "system" || message.parent_tool_use_id) return;
    if (message.subtype === "status" && message.status === "compacting") {
      if (this.pending) return;
      this.pending = `compact:${randomUUID()}`;
      return { id: this.pending, type: "compaction", status: "loading" };
    }
    if (message.subtype !== "compact_boundary") return;
    if (message.uuid && this.completed.has(message.uuid)) return;
    const id = this.pending ?? `compact:${message.uuid || randomUUID()}`;
    this.pending = undefined;
    if (message.uuid) {
      this.completed.add(message.uuid);
      if (this.completed.size > 128) this.completed.delete(this.completed.values().next().value!);
    }
    const metadata = message.compact_metadata ?? {};
    return {
      id,
      type: "compaction",
      status: "completed",
      ...(metadata.trigger === "manual" || metadata.trigger === "auto"
        ? { trigger: metadata.trigger }
        : {}),
      ...(typeof metadata.pre_tokens === "number" &&
      Number.isFinite(metadata.pre_tokens) &&
      metadata.pre_tokens >= 0
        ? { preTokens: metadata.pre_tokens }
        : {}),
    };
  }
}

export function toolItem(block: any, cwd: string): ProviderTimelineItem {
  const input = block.input ?? {},
    name = String(block.name ?? "Tool");
  let detail: ProviderToolCallDetail = { type: "unknown", input, output: null };
  if (name === "Bash" && typeof input.command === "string")
    detail = { type: "shell", command: input.command, cwd };
  else if (name === "Read" && typeof input.file_path === "string")
    detail = { type: "read", filePath: input.file_path };
  else if (name === "Edit" && typeof input.file_path === "string")
    detail = {
      type: "edit",
      filePath: input.file_path,
      oldString: input.old_string,
      newString: input.new_string,
    };
  else if (name === "Write" && typeof input.file_path === "string")
    detail = { type: "write", filePath: input.file_path, content: input.content };
  else if ((name === "Grep" || name === "Glob") && typeof input.pattern === "string")
    detail = { type: "search", query: input.pattern, toolName: name === "Grep" ? "grep" : "glob" };
  else if (name === "WebSearch" && typeof input.query === "string")
    detail = { type: "search", query: input.query, toolName: "web_search" };
  else if (name === "WebFetch" && typeof input.url === "string")
    detail = { type: "fetch", url: input.url, prompt: input.prompt };
  else if (name === "Agent" || name === "Task")
    detail = {
      type: "sub_agent",
      description: input.description,
      subAgentType: input.subagent_type,
      log: "",
    };
  else if (name === "TodoWrite" && Array.isArray(input.todos))
    detail = {
      type: "plain_text",
      label: "Update tasks",
      text: input.todos
        .map((todo: any) => `${todo.status === "completed" ? "[x]" : "[ ]"} ${todo.content ?? ""}`)
        .join("\n"),
    };
  else if (
    /(?:^|__)(?:run_command|paseo_run_command)$/u.test(name) &&
    typeof input.command === "string"
  )
    detail = {
      type: "shell",
      command: input.command,
      ...(typeof input.dir === "string" ? { cwd: input.dir } : {}),
    };
  else if (
    /(?:^|__)(?:run_command|paseo_run_command)$/u.test(name) &&
    typeof input.commandFile === "string"
  )
    detail = {
      type: "shell",
      command: `@${input.commandFile}`,
      ...(typeof input.dir === "string" ? { cwd: input.dir } : {}),
    };
  const summary =
    typeof input.description === "string" && input.description.trim()
      ? input.description.trim()
      : detail.type === "shell"
        ? detail.command.split(/\r?\n/u)[0]
        : detail.type === "search"
          ? detail.query
          : detail.type === "fetch"
            ? detail.url
            : undefined;
  return {
    id: block.id,
    type: "tool_call",
    callId: block.id,
    name: summary ? `${name}: ${summary.slice(0, 140)}` : name,
    status: "running",
    error: null,
    detail,
    metadata: { toolName: name },
  };
}

export function toolResult(
  previous: Extract<ProviderTimelineItem, { type: "tool_call" }>,
  block: any,
): ProviderTimelineItem {
  // Keep binary payloads out of tool cards and persisted error details.
  block = { ...block, content: splitToolImages(block.content).content };
  const output =
    typeof block.content === "string"
      ? block.content
      : Array.isArray(block.content)
        ? block.content
            .filter((part: any) => part.type === "text")
            .map((part: any) => part.text)
            .join("\n")
        : "";
  let detail = previous.detail;
  if (detail.type === "shell") {
    let parsed;
    try {
      parsed = JSON.parse(output);
    } catch {
      /* Native Bash outputs plain text. */
    }
    detail = {
      ...detail,
      output: typeof parsed?.output === "string" ? parsed.output : output,
      ...(typeof parsed?.exit_code === "number" ? { exitCode: parsed.exit_code } : {}),
    };
  } else if (detail.type === "read") detail = { ...detail, content: output };
  else if (detail.type === "unknown") detail = { ...detail, output: block.content ?? null };
  else if (detail.type === "search") detail = { ...detail, content: output };
  else if (detail.type === "fetch") detail = { ...detail, result: output };
  else if (detail.type === "sub_agent") detail = { ...detail, log: output };
  return {
    ...previous,
    ...(block.is_error
      ? { status: "failed" as const, error: block.content ?? "Tool failed" }
      : { status: "completed" as const, error: null }),
    detail,
  };
}

export function todoItem(block: any): ProviderTimelineItem | undefined {
  if (block.name !== "TodoWrite" || !Array.isArray(block.input?.todos)) return;
  return {
    id: "claude-todos",
    type: "todo",
    items: block.input.todos
      .filter((todo: any) => typeof todo?.content === "string")
      .map((todo: any, index: number) => ({
        id: String(index),
        text: todo.content,
        completed: todo.status === "completed",
        status: ["pending", "in_progress", "completed"].includes(todo.status)
          ? todo.status
          : "pending",
        ...(typeof todo.activeForm === "string" ? { activeForm: todo.activeForm } : {}),
      })),
  };
}

interface MessageState {
  id: string;
  blocks: Map<string, any>;
  snapshots: Set<string>;
  nextSnapshot: number;
}

/** SDK assistant snapshots contain completed blocks, not the full indexed message. */
export class TimelineStream {
  private messageId = "";
  private messages = new Map<string, MessageState>();
  private sequence = 0;
  private state(id: string) {
    let state = this.messages.get(id);
    if (!state) {
      state = { id, blocks: new Map(), snapshots: new Set(), nextSnapshot: 0 };
      this.messages.set(id, state);
      if (this.messages.size > 128) this.messages.delete(this.messages.keys().next().value!);
    }
    return state;
  }
  private render(state: MessageState, type: string): ProviderTimelineItem | undefined {
    const text = [...state.blocks.values()]
      .filter((block) => block.type === type)
      .map((block) => (type === "thinking" ? block.thinking : block.text))
      .filter((value) => typeof value === "string" && value.length)
      .join("\n\n");
    if (!text) return;
    return {
      id: `${state.id}:${type}`,
      type: type === "thinking" ? "reasoning" : "assistant_message",
      text,
    };
  }
  receive(message: any, cwd: string): ProviderTimelineItem | undefined {
    if (message.parent_tool_use_id || message.type !== "stream_event") return;
    const event = message.event;
    const explicitId = event?.message_id ?? event?.message?.id ?? message.message_id;
    if (event?.type === "message_start") {
      this.messageId = explicitId || `stream-message-${++this.sequence}`;
      this.state(this.messageId);
      return;
    }
    const id = explicitId || this.messageId;
    if (!id) return;
    const state = this.state(id),
      key = `stream:${event?.index}`;
    if (event?.type === "content_block_start" && !state.blocks.has(key))
      state.blocks.set(key, { ...event.content_block, json: "", snapshotApplied: false });
    const block = state.blocks.get(key);
    if (!block) return;
    if (event.type === "content_block_delta") {
      // The SDK can deliver the authoritative snapshot before content_block_stop.
      if (block.snapshotApplied) return;
      if (event.delta?.type === "thinking_delta")
        block.thinking = (block.thinking ?? "") + event.delta.thinking;
      else if (event.delta?.type === "text_delta")
        block.text = (block.text ?? "") + event.delta.text;
      else if (event.delta?.type === "input_json_delta") {
        block.json += event.delta.partial_json;
        try {
          block.input = JSON.parse(block.json);
        } catch {
          return;
        }
      } else return;
    } else if (event.type !== "content_block_start") return;
    if (block.type === "thinking" || block.type === "text") return this.render(state, block.type);
    if (block.type === "tool_use") return toolItem(block, cwd);
  }

  snapshot(message: any, cwd: string): ProviderTimelineItem[] {
    if (message.parent_tool_use_id || message.type !== "assistant") return [];
    const id = message.message_id || message.message?.id || this.messageId || message.uuid;
    const state = this.state(id || `snapshot-message-${++this.sequence}`);
    const content = message.message?.content ?? [];
    const snapshotKey = message.uuid || JSON.stringify(content);
    if (state.snapshots.has(snapshotKey)) return [];
    state.snapshots.add(snapshotKey);
    const changed = new Set<string>(),
      rows: ProviderTimelineItem[] = [];
    for (const value of content) {
      if (value.type !== "thinking" && value.type !== "text" && value.type !== "tool_use") continue;
      // Match the earliest unsnapshotted block of this kind. Snapshot-local array
      // offsets are unrelated to stream indexes (e.g. text index 1 becomes 0).
      let block = [...state.blocks.values()].find(
        (candidate) =>
          !candidate.snapshotApplied &&
          candidate.type === value.type &&
          (value.type !== "tool_use" || candidate.id === value.id),
      );
      if (!block)
        block = [...state.blocks.values()].find(
          (candidate) =>
            candidate.snapshotApplied &&
            candidate.type === value.type &&
            (value.type === "tool_use"
              ? candidate.id === value.id
              : value.type === "thinking"
                ? candidate.thinking === value.thinking
                : candidate.text === value.text),
        );
      if (!block) {
        block = {};
        state.blocks.set(`snapshot:${++state.nextSnapshot}`, block);
      }
      const previousText = value.type === "thinking" ? block.thinking : block.text;
      Object.assign(block, value, { snapshotApplied: true });
      if (previousText && value.type === "thinking" && !value.thinking)
        block.thinking = previousText;
      if (previousText && value.type === "text" && !value.text) block.text = previousText;
      if (value.type === "tool_use") rows.push(toolItem(value, cwd));
      else changed.add(value.type);
    }
    for (const type of changed) {
      const row = this.render(state, type);
      if (row) rows.push(row);
    }
    return rows;
  }
}
