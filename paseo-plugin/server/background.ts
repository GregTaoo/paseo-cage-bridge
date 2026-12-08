import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";

export class BackgroundTasks {
  readonly active = new Map<string, { id: string; name: string }>();
  unknown = false;
  private known = new Map<string, { id: string; name: string }>();
  receive(message: any): ProviderTimelineItem[] {
    if (message.parent_tool_use_id || message.type !== "system") return [];
    if (message.subtype === "background_tasks_changed") {
      if (!Array.isArray(message.tasks)) {
        this.unknown = true;
        return [];
      }
      this.active.clear();
      this.unknown = false;
      for (const task of message.tasks) {
        const id = task.task_id ?? task.id;
        if (typeof id !== "string") {
          this.unknown = true;
          continue;
        }
        if (["completed", "failed", "stopped"].includes(task.status)) continue;
        const entry = {
          id: typeof task.tool_use_id === "string" ? task.tool_use_id : `task:${id}`,
          name: task.description || task.task_type || "Background task",
        };
        this.active.set(id, entry);
        this.known.set(id, entry);
      }
      return [];
    }
    if (!["task_started", "task_progress", "task_notification"].includes(message.subtype))
      return [];
    if (typeof message.task_id !== "string") {
      this.unknown = true;
      return [];
    }
    const key = message.task_id;
    const task = this.known.get(key) ?? {
      id: typeof message.tool_use_id === "string" ? message.tool_use_id : `task:${key}`,
      name: message.description || message.task_type || "Background task",
    };
    this.known.set(key, task);
    const ended =
      message.subtype === "task_notification" &&
      ["completed", "failed", "stopped"].includes(message.status);
    if (ended) this.active.delete(key);
    else this.active.set(key, task);
    const log = [
      message.summary,
      message.last_tool_name ? `Current tool: ${message.last_tool_name}` : undefined,
      message.output_file ? `Output: ${message.output_file}` : undefined,
    ]
      .filter((value) => typeof value === "string")
      .join("\n");
    return [
      {
        id: task.id,
        type: "tool_call",
        callId: task.id,
        name: task.name,
        ...(message.status === "failed"
          ? { status: "failed" as const, error: message.summary || "Background task failed" }
          : {
              status: ended
                ? message.status === "stopped"
                  ? ("canceled" as const)
                  : ("completed" as const)
                : ("running" as const),
              error: null,
            }),
        detail: { type: "sub_agent", description: task.name, log },
        metadata: { nativeTaskId: key },
      },
    ];
  }
}
