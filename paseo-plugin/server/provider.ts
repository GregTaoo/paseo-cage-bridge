import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderRegistration,
  type ProviderConnection,
  type ProviderConnectRequest,
  type ProviderEvent,
  type ProviderInput,
  type ProviderSessionConfig,
  type ProviderTimelineItem,
  type ProviderPermissionResponse,
  type ProviderCatalog,
  type ProviderMetric,
} from "@getpaseo/plugin/server/provider";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { atomicJson, readConfig, resolveExecutable, stateDirectory } from "./config.js";
import { loadCatalog } from "./catalog.js";
import { registerPaseoMcp, type PaseoMcpSession } from "./paseo-mcp.js";
import { ContextUsage, mcpConnectionSummary } from "./context-usage.js";
import { TimelineStream, CompactionStream, toolResult, todoItem } from "./timeline.js";
import { splitToolImages, renderToolImage } from "./images.js";
import { listCageSessions, loadCageSession } from "./sessions.js";
import { commandsFromMetadata } from "./catalog.js";
import { permissionRequest, permissionInput } from "./permissions.js";
import { BackgroundTasks } from "./background.js";

const supported = [
  "prompt.message",
  "prompt.image",
  "prompt.command",
  "prompt.steer",
  "permission",
  "session.persistence",
  "session.configure",
  "session.metrics",
  "session.list",
  "session.can_stop_runtime",
];
interface Session {
  id: string;
  nativeId: string;
  config: ProviderSessionConfig;
  accountId: string;
  resume: boolean;
  child?: ChildProcessWithoutNullStreams;
  turnId?: string;
  clientMessageId?: string;
  items: Map<string, ProviderTimelineItem>;
  pendingImages: Set<string>;
  permissions: Map<string, any>;
  stderr: string;
  sequence: number;
  closeRequested: boolean;
  writes: Promise<void>;
  interrupting?: boolean;
  onIdle?: () => void;
  unstartedSteers: Set<string>;
  unstartedPrompts: Set<string>;
  supportsCommandLifecycle?: boolean;
  supportsCancelQueued?: boolean;
  pendingInterrupt?: { id: string; stillQueued?: string[] };
  initialization?: { id: string; resolve: () => void; reject: (error: Error) => void };
  paseoMcp?: PaseoMcpSession;
  configuring?: boolean;
  starting?: boolean;
  controls: Map<string, { resolve(value: any): void; reject(error: Error): void }>;
  context: ContextUsage;
  contextVersion: number;
  contextUnsupported?: boolean;
  stream: TimelineStream;
  contextPublished?: string;
  catalog: ProviderCatalog;
  contextDetails?: ProviderMetric[];
  metricsPublished?: string;
  cageSessionId?: string;
  compaction: CompactionStream;
  background: BackgroundTasks;
  commands: ReturnType<typeof commandsFromMetadata>;
}
export function createCageProvider(): ProviderRegistration {
  return {
    id: "claude-cage",
    label: "Claude Cage",
    description: "Claude sessions managed exclusively through the installed Cage CLI.",
    catalogRefresh: "on_demand",
    async getCatalogCacheKey(options) {
      const config = await readConfig();
      return JSON.stringify([
        "claude-cage-runtime-catalog",
        config.cageExecutable,
        config.accountId,
        options.scope === "workspace" ? options.cwd : config.projectDirectory,
        options.force ? Date.now() : Math.floor(Date.now() / 300000),
      ]);
    },
    async status() {
      try {
        const config = await readConfig();
        const path = await resolveExecutable("cage", config.cageExecutable);
        const result = await execCommand(path, ["version"], { timeout: 5000 });
        return { available: true, diagnostic: result.stdout.trim() };
      } catch (error) {
        return { available: false, diagnostic: String(error) };
      }
    },
    async connect(request) {
      return createConnection(request);
    },
  };
}

const defaultRuntime = {
  readConfig,
  resolveExecutable,
  spawnProcess,
  terminateProcess,
  loadCatalog,
  registerPaseoMcp,
  listCageSessions,
  loadCageSession,
  controlTimeoutMs: 10000,
};
export function createConnection(
  request: ProviderConnectRequest,
  overrides: Partial<typeof defaultRuntime> = {},
): ProviderConnection {
  const runtime = { ...defaultRuntime, ...overrides };
  if (!request.versions.includes(1)) throw new Error("Paseo provider protocol 1 is required");
  const capabilities = negotiateProviderCapabilities(request.capabilities, supported);
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, Session>();
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const snapshotPath = (id: string) =>
    join(stateDirectory(), "sessions", createHash("sha256").update(id).digest("hex") + ".json");
  function persist(s: Session) {
    const snapshot = {
      nativeId: s.nativeId,
      accountId: s.accountId,
      items: [...s.items.values()],
      context: s.context.usage(),
    };
    s.writes = s.writes.then(() => atomicJson(snapshotPath(s.nativeId), snapshot));
    void s.writes.catch((error) => console.error("Session snapshot:", String(error)));
  }
  function item(s: Session, row: ProviderTimelineItem) {
    s.items.set(row.id, row);
    emit({ type: "timeline.item", sessionId: s.id, item: row });
  }
  function publishConfig(s: Session) {
    const { model, mode, thinkingOption } = s.config;
    emit({
      type: "session.config",
      sessionId: s.id,
      config: {
        ...(model ? { model } : {}),
        mode: mode ?? s.catalog.defaultMode ?? "manual",
        ...(thinkingOption ? { thinkingOption } : {}),
        models: s.catalog.models,
        modes: s.catalog.modes,
        thinkingOptions:
          s.catalog.models.find((value) => value.id === model)?.thinkingOptions ??
          s.catalog.thinkingOptions ??
          [],
        providerOptions: {},
      },
    });
  }
  function finish(s: Session, state: "completed" | "failed" | "canceled", error?: string) {
    if (!s.turnId) return;
    if (s.interrupting) state = "canceled";
    emit({
      type: "session.turn",
      sessionId: s.id,
      turnId: s.turnId,
      state,
      ...(error ? { error: { message: error } } : {}),
    });
    s.turnId = undefined;
    s.clientMessageId = undefined;
    s.interrupting = false;
    s.unstartedSteers.clear();
    s.unstartedPrompts.clear();
    s.pendingInterrupt = undefined;
    for (const id of s.permissions.keys())
      emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: id });
    s.permissions.clear();
    persist(s);
    s.onIdle?.();
    s.onIdle = undefined;
    if (s.child && state !== "canceled") {
      void refreshContext(s);
      refreshMcp(s);
    }
  }
  function write(s: Session, value: unknown) {
    if (!s.child || s.child.stdin.destroyed)
      throw new Error("Cage session has no running transport");
    s.child.stdin.write(JSON.stringify(value) + "\n");
  }
  async function control(s: Session, request: Record<string, unknown>) {
    const id = randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<any>((resolve, reject) => {
        s.controls.set(id, { resolve, reject });
        timer = setTimeout(
          () => reject(new Error(`Cage control ${request.subtype} timed out`)),
          runtime.controlTimeoutMs,
        );
        write(s, { type: "control_request", request_id: id, request });
      });
    } finally {
      if (timer) clearTimeout(timer);
      s.controls.delete(id);
    }
  }
  function publishContext(s: Session) {
    const usage = s.context.usage();
    const signature = JSON.stringify(usage);
    if (Object.keys(usage).length && signature !== s.contextPublished) {
      s.contextPublished = signature;
      emit({ type: "session.usage", sessionId: s.id, usage });
    }
    if (capabilities.includes("session.metrics")) {
      const metrics = s.context.metrics(s.contextDetails),
        metricsSignature = JSON.stringify(metrics);
      if (metricsSignature !== s.metricsPublished) {
        s.metricsPublished = metricsSignature;
        emit({ type: "session.metrics", sessionId: s.id, metrics });
      }
    }
  }
  async function refreshContext(s: Session) {
    if (s.contextUnsupported || !s.child) return;
    const child = s.child,
      version = s.contextVersion;
    try {
      const value = await control(s, { subtype: "get_context_usage" });
      if (s.child !== child || s.contextVersion !== version) return;
      s.contextDetails = s.context.native(value);
      publishContext(s);
      persist(s);
    } catch (error) {
      if (/unknown|unsupported|not supported|unrecognized/iu.test(String(error)))
        s.contextUnsupported = true;
      // Older Cage runtimes still supply per-request usage in stream-json.
    }
  }
  function reportMcp(s: Session, value: any) {
    for (const server of mcpConnectionSummary(value)) {
      if (
        server.status !== "failed" &&
        server.status !== "needs-auth" &&
        server.status !== "disconnected"
      )
        continue;
      emit({
        type: "session.notice",
        sessionId: s.id,
        notice: {
          id: "cage-computer-connection",
          severity: "warning",
          title: `Cage computer MCP: ${server.status}`,
          description:
            server.error ||
            "Cage has not reported a connected computer MCP. Authentication and the connection are managed by Cage.",
        },
      });
    }
  }
  function refreshMcp(s: Session) {
    const child = s.child;
    if (!child) return;
    void control(s, { subtype: "mcp_status" })
      .then((value) => {
        if (s.child === child) reportMcp(s, value);
      })
      .catch(() => {});
  }
  function receive(s: Session, message: any) {
    if (message.type === "control_response" && s.controls.has(message.response?.request_id)) {
      const pending = s.controls.get(message.response.request_id)!;
      if (message.response.subtype === "success") pending.resolve(message.response.response);
      else pending.reject(new Error(message.response.error ?? "Cage control request failed"));
      return;
    }
    if (
      message.type === "control_response" &&
      message.response?.request_id === s.initialization?.id
    ) {
      if (message.response.subtype === "success") {
        if (Array.isArray(message.response.response?.commands)) {
          s.commands = commandsFromMetadata(message.response.response);
          emit({ type: "session.commands", sessionId: s.id, commands: s.commands });
        }
        if (JSON.stringify(message.response.response ?? "").includes("interrupt_cancel_queued_v1"))
          s.supportsCancelQueued = true;
        s.initialization?.resolve();
      } else
        s.initialization?.reject(new Error(message.response.error ?? "Cage initialization failed"));
      return;
    }
    if (
      message.type === "control_response" &&
      s.pendingInterrupt &&
      message.response?.request_id === s.pendingInterrupt.id
    ) {
      const stillQueued = message.response?.response?.still_queued;
      if (Array.isArray(stillQueued)) s.pendingInterrupt.stillQueued = stillQueued;
      return;
    }
    if (!message.parent_tool_use_id) {
      s.context.receive(message);
      publishContext(s);
    }
    const streamedItem = s.stream.receive(message, s.config.cwd);
    if (streamedItem) item(s, streamedItem);
    const compact = s.compaction.receive(message);
    if (compact) item(s, compact);
    for (const row of s.background.receive(message)) item(s, row);
    if (message.type === "control_request" && message.request?.subtype === "can_use_tool") {
      const id = message.request_id;
      s.permissions.set(id, message.request);
      emit({
        type: "session.permission",
        sessionId: s.id,
        request: permissionRequest(id, message.request),
      });
    } else if (message.type === "assistant") {
      for (const row of s.stream.snapshot(message, s.config.cwd)) item(s, row);
      if (!message.parent_tool_use_id)
        for (const block of message.message?.content ?? []) {
          const todos = todoItem(block);
          if (todos) item(s, todos);
          if (block.type === "tool_use" && block.input?.run_in_background)
            s.background.unknown = true;
        }
    } else if (message.type === "user") {
      for (const block of message.message?.content ?? []) {
        if (block.type !== "tool_result") continue;
        const previous = s.items.get(block.tool_use_id);
        if (previous?.type !== "tool_call") continue;
        item(s, toolResult(previous, block));
        const { images } = splitToolImages(block.content);
        for (const [index, image] of images.entries()) {
          const id = `tool-image:${block.tool_use_id}:${index}`;
          if (s.items.has(id) || s.pendingImages.has(id)) continue;
          s.pendingImages.add(id);
          void renderToolImage(image)
            .catch(
              () =>
                "Image preview unavailable: unsupported image or attachment could not be saved.",
            )
            .then((text) => {
              s.pendingImages.delete(id);
              item(s, { id, type: "assistant_message", text });
              persist(s);
            });
        }
      }
    } else if (message.type === "command_lifecycle") {
      s.supportsCommandLifecycle = true;
      const uuid = message.command_uuid ?? message.uuid;
      if (typeof uuid === "string" && message.state !== "queued") {
        s.unstartedSteers.delete(uuid);
        s.unstartedPrompts.delete(uuid);
      }
    } else if (message.type === "result") {
      if (message.parent_tool_use_id) return;
      const supersededBySteer =
        !s.interrupting &&
        s.unstartedSteers.size > 0 &&
        (s.supportsCommandLifecycle ||
          message.terminal_reason === "aborted_streaming" ||
          message.terminal_reason === "aborted_tools" ||
          message.is_error === true ||
          (typeof message.subtype === "string" && message.subtype !== "success"));
      if (supersededBySteer) {
        s.stream = new TimelineStream();
        return;
      }
      if (message.usage && s.turnId)
        emit({
          type: "session.usage",
          sessionId: s.id,
          turnId: s.turnId,
          usage: {
            inputTokens: message.usage.input_tokens,
            outputTokens: message.usage.output_tokens,
            cachedInputTokens: message.usage.cache_read_input_tokens,
            totalCostUsd: message.total_cost_usd,
            ...s.context.usage(),
          },
        });
      finish(
        s,
        message.is_error ? "failed" : "completed",
        message.is_error
          ? (message.errors?.join("\n") ?? message.result ?? "Cage turn failed")
          : undefined,
      );
    } else if (message.type === "system" && message.subtype === "init") {
      reportMcp(s, message);
      if (JSON.stringify(message).includes("interrupt_cancel_queued_v1"))
        s.supportsCancelQueued = true;
      else s.supportsCancelQueued = false;
      if (s.catalog.modes.some((mode) => mode.id === message.permissionMode))
        s.config = { ...s.config, mode: message.permissionMode };
      publishConfig(s);
      if (message.session_id && message.session_id !== s.nativeId) {
        s.nativeId = message.session_id;
        emitPersistence(s);
      }
    }
  }
  async function releasePaseoMcp(s: Session) {
    const registered = s.paseoMcp;
    s.paseoMcp = undefined;
    await registered?.close();
  }
  function emitPersistence(s: Session) {
    emit({
      type: "session.persistence",
      sessionId: s.id,
      persistence: {
        version: 1,
        data: {
          nativeId: s.nativeId,
          accountId: s.accountId,
          started: s.resume,
          ...(s.cageSessionId ? { cageSessionId: s.cageSessionId } : {}),
          ...(s.paseoMcp?.key ? { paseoMcpKey: s.paseoMcp.key } : {}),
        },
      },
    });
  }
  async function start(s: Session) {
    const config = await runtime.readConfig();
    const executable = await runtime.resolveExecutable("cage", config.cageExecutable);
    const args = s.accountId ? ["account", "run", s.accountId, "--"] : ["claude"];
    args.push(
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-prompt-tool",
      "stdio",
    );
    args.push(s.resume ? "--resume" : "--session-id", s.nativeId);
    if (s.config.model && s.config.model !== "default") args.push("--model", s.config.model);
    const nativeMode = s.config.mode || "manual";
    args.push("--permission-mode", nativeMode, "--permission-prompts", "host");
    // Enables switching to bypass later; the selected permission-mode still governs tools.
    args.push("--allow-dangerously-skip-permissions", "--include-partial-messages");
    if (s.config.thinkingOption) args.push("--effort", s.config.thinkingOption);
    const systemPrompt = [s.config.systemPrompt, s.paseoMcp?.instructions]
      .filter(Boolean)
      .join("\n\n");
    if (systemPrompt)
      args.push("--system-prompt-snapshot", "off", "--append-system-prompt", systemPrompt);
    let child: ChildProcessWithoutNullStreams;
    child = runtime.spawnProcess(executable, args, {
      cwd: s.config.cwd,
      env: { ...process.env, ...s.config.env },
      stdio: "pipe",
      windowsHide: true,
    });
    s.child = child;
    s.closeRequested = false;
    s.supportsCommandLifecycle = false;
    s.supportsCancelQueued = false;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (s.child !== child) return;
      try {
        receive(s, JSON.parse(line));
      } catch (error) {
        s.stderr = (s.stderr + "\n" + String(error) + ": " + line).slice(-16000);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      s.stderr = (s.stderr + chunk).slice(-16000);
    });
    child.stdin.on("error", (error) => finish(s, "failed", String(error)));
    child.on("error", (error) => {
      s.initialization?.reject(error);
      finish(s, "failed", String(error));
    });
    child.on("close", (code) => {
      lines.close();
      if (s.child !== child) return;
      s.child = undefined;
      s.unstartedSteers.clear();
      s.unstartedPrompts.clear();
      s.initialization?.reject(
        new Error(s.stderr || `Cage closed before initialization (${code})`),
      );
      for (const pending of s.controls.values())
        pending.reject(new Error(`Cage transport closed (${code})`));
      s.controls.clear();
      if (s.turnId)
        finish(
          s,
          s.closeRequested ? "canceled" : "failed",
          s.stderr || `Cage transport closed (${code})`,
        );
    });
    let initializationTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const id = randomUUID();
        s.initialization = { id, resolve, reject };
        initializationTimer = setTimeout(
          () => reject(new Error("Cage initialization timed out")),
          45000,
        );
        write(s, {
          type: "control_request",
          request_id: id,
          request: { subtype: "initialize", hooks: {} },
        });
      });
    } catch (error) {
      await runtime.terminateProcess(child);
      throw error;
    } finally {
      if (initializationTimer) clearTimeout(initializationTimer);
      s.initialization = undefined;
    }
    publishConfig(s);
    refreshMcp(s);
    void refreshContext(s);
  }
  async function permission(s: Session, id: string, response: ProviderPermissionResponse) {
    const pending = s.permissions.get(id);
    if (!pending) throw new Error("Unknown permission ID");
    write(s, {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: id,
        response:
          response.behavior === "allow"
            ? {
                behavior: "allow",
                updatedInput: permissionInput(pending, response.updatedInput),
                ...(response.updatedPermissions
                  ? { updatedPermissions: response.updatedPermissions }
                  : {}),
              }
            : {
                behavior: "deny",
                message: response.message ?? "Denied in Paseo",
                interrupt: response.interrupt ?? false,
              },
      },
    });
    s.permissions.delete(id);
    emit({ type: "session.permission_resolved", sessionId: s.id, permissionId: id });
  }
  async function send(input: ProviderInput) {
    try {
      if (input.type === "catalog") {
        const { commands: _commands, ...catalog } = await runtime.loadCatalog(input.cwd);
        emit({ type: "catalog", requestId: input.requestId, catalog });
        return;
      }
      if (input.type === "sessions") {
        emit({
          type: "sessions",
          requestId: input.requestId,
          sessions: await runtime.listCageSessions(input),
        });
        return;
      }
      if (input.type === "session.open") {
        const config = await runtime.readConfig();
        const saved = input.persistence?.data as
          | {
              nativeId?: string;
              accountId?: string;
              paseoMcpKey?: string;
              started?: boolean;
              cageSessionId?: string;
            }
          | undefined;
        if (input.persistence && (input.persistence.version !== 1 || !saved?.nativeId))
          throw new Error("Unsupported Cage persistence");
        let history: ProviderTimelineItem[] = [];
        let contextSnapshot;
        let imported: Awaited<ReturnType<typeof loadCageSession>> | undefined;
        let snapshotFound = false;
        if (saved?.nativeId) {
          try {
            const snapshot = JSON.parse(await readFile(snapshotPath(saved.nativeId), "utf8"));
            history = snapshot.items ?? [];
            contextSnapshot = snapshot.context;
            snapshotFound = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        if (saved?.cageSessionId && !snapshotFound) {
          imported = await runtime.loadCageSession(saved.cageSessionId, input.config.cwd);
          if (imported.nativeId !== saved.nativeId || imported.accountId !== saved.accountId)
            throw new Error(
              "Cage session identity changed since discovery; refresh the import list",
            );
          history = imported.rows;
        }
        const catalog = await runtime.loadCatalog(input.config.cwd);
        const model = input.config.model || catalog.defaultModel;
        // Older sessions can contain Paseo's generic "default" mode. Resolve it
        // to Cage's real default instead of launching with an unsupported alias.
        const mode = catalog.modes.some((value) => value.id === input.config.mode)
          ? input.config.mode
          : (catalog.defaultMode ?? "manual");
        const s: Session = {
          id: input.sessionId,
          nativeId: saved?.nativeId ?? randomUUID(),
          accountId:
            saved?.accountId ?? input.config.env.CAGE_BRIDGE_ACCOUNT_ID ?? config.accountId,
          config: { ...input.config, model, mode },
          catalog,
          cageSessionId: saved?.cageSessionId,
          resume: saved?.started ?? history.some((item) => item.type === "user_message"),
          items: new Map(history.map((row) => [row.id, row])),
          pendingImages: new Set(),
          permissions: new Map(),
          stderr: "",
          sequence: 0,
          closeRequested: false,
          writes: Promise.resolve(),
          unstartedSteers: new Set(),
          unstartedPrompts: new Set(),
          controls: new Map(),
          context: new ContextUsage(),
          contextVersion: 0,
          stream: new TimelineStream(),
          compaction: new CompactionStream(),
          background: new BackgroundTasks(),
          commands: commandsFromMetadata(catalog),
        };
        s.context.restore(contextSnapshot);
        s.paseoMcp = await runtime.registerPaseoMcp(input.config.mcpServers, saved?.paseoMcpKey);
        sessions.set(s.id, s);
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: s.id,
          capabilities,
          restoration: "core",
          cwd: s.config.cwd,
          ...(imported?.title ? { title: imported.title } : {}),
          persistence: {
            version: 1,
            data: {
              nativeId: s.nativeId,
              accountId: s.accountId,
              started: s.resume,
              ...(s.cageSessionId ? { cageSessionId: s.cageSessionId } : {}),
              ...(s.paseoMcp?.key ? { paseoMcpKey: s.paseoMcp.key } : {}),
            },
          },
        });
        if (imported?.truncated)
          emit({
            type: "session.notice",
            sessionId: s.id,
            notice: {
              id: "cage-import-truncated",
              severity: "info",
              title: "Cage history is truncated",
              description:
                "Paseo shows the history retained by Cage. Continuing uses the original native CLI session.",
            },
          });
        publishConfig(s);
        emit({ type: "session.commands", sessionId: s.id, commands: s.commands });
        if (s.paseoMcp.unsupported.length)
          emit({
            type: "session.notice",
            sessionId: s.id,
            notice: {
              id: "custom-mcp-not-connected",
              severity: "warning",
              title: "Custom MCP servers require Cage plugins",
              description: `These additional servers were not connected: ${s.paseoMcp.unsupported.join(", ")}. Native Paseo tools use the Cage host plugin.`,
            },
          });
        // Opening a tab never starts a conversation. Catalog metadata is queried
        // independently by the Cage plugin with no user messages.
        if (saved && input.history === "replay") for (const row of history) item(s, row);
        if (imported) persist(s);
        publishContext(s);
        emit({ type: "session.ready", requestId: input.requestId, sessionId: s.id });
        return;
      }
      if (input.type === "request.cancel") return;
      if (!("sessionId" in input)) throw new Error(`Unsupported operation ${input.type}`);
      const s = sessions.get(input.sessionId);
      if (!s) throw new Error("Unknown Cage session");
      if (input.type === "session.can_stop_runtime") {
        emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: s.id,
          canStop:
            !s.turnId &&
            !s.starting &&
            !s.configuring &&
            !s.permissions.size &&
            !s.background.active.size &&
            !s.background.unknown,
        });
        return;
      }
      if (input.type === "session.configure") {
        if (s.starting || s.configuring)
          throw new Error(
            "Cage session is busy; change configuration after the current operation finishes",
          );
        s.configuring = true;
        try {
          const changes = input.changes;
          if (
            Object.keys(changes.providerOptions ?? {}).length ||
            Object.keys(changes.settings ?? {}).length
          )
            throw new Error("Claude Cage has no configurable provider options");
          const catalog = await runtime.loadCatalog(s.config.cwd);
          const model =
            changes.model === null
              ? catalog.defaultModel
              : (changes.model ?? s.config.model ?? catalog.defaultModel);
          const mode =
            changes.mode === null
              ? (catalog.defaultMode ?? "manual")
              : (changes.mode ?? s.config.mode ?? catalog.defaultMode ?? "manual");
          const selectedModel = catalog.models.find((value) => value.id === model);
          if (model !== undefined && !selectedModel)
            throw new Error(`Unknown Cage model: ${model}`);
          if (!catalog.modes.some((value) => value.id === mode))
            throw new Error(`Unknown Cage permission mode: ${mode}`);
          const thinkingOptions = selectedModel?.thinkingOptions ?? catalog.thinkingOptions ?? [];
          let thinkingOption =
            changes.thinkingOption === null
              ? undefined
              : (changes.thinkingOption ?? s.config.thinkingOption);
          if (thinkingOption && !thinkingOptions.some((value) => value.id === thinkingOption)) {
            if (changes.thinkingOption != null)
              throw new Error(`Unsupported thinking option for ${model}: ${thinkingOption}`);
            thinkingOption = undefined;
          }
          const modelChanged = (model ?? "default") !== (s.config.model ?? "default");
          const effortChanged = thinkingOption !== s.config.thinkingOption;
          const launchChanged = modelChanged || effortChanged;
          const onlyModelChanged =
            modelChanged && !effortChanged && mode === (s.config.mode ?? "manual");
          if (launchChanged && !onlyModelChanged && s.turnId)
            throw new Error(
              "Cage session is busy; effort or combined configuration changes require an idle session",
            );
          // A mode-only change is acknowledged by the running CLI without interrupting its turn.
          if (s.child && !launchChanged && mode !== (s.config.mode ?? "manual"))
            await control(s, { subtype: "set_permission_mode", mode });
          else if (s.child && onlyModelChanged)
            await control(s, {
              subtype: "set_model",
              model: model === "default" ? null : (model ?? null),
            });
          else if (s.child && launchChanged) {
            const child = s.child;
            await runtime.terminateProcess(child);
            if (s.child === child) s.child = undefined;
          }
          s.config = { ...s.config, model, mode, thinkingOption };
          s.catalog = catalog;
          publishConfig(s);
          emit({ type: "request.completed", requestId: input.requestId });
        } finally {
          s.configuring = false;
        }
        return;
      }
      if (input.type === "session.prompt") {
        const steering = Boolean(s.turnId && input.prompt.delivery === "steer");
        if ((s.turnId && !steering) || s.starting || s.configuring)
          throw new Error("Cage session is busy");
        const prompt = input.prompt.input;
        if (prompt.type === "command" && steering)
          throw new Error("Commands cannot steer an active turn");
        if (
          prompt.type === "command" &&
          !s.commands.some((command) => command.name === prompt.name)
        )
          throw new Error("This command was not reported by Cage");
        const blocks =
          prompt.type === "command"
            ? [
                {
                  type: "text" as const,
                  text: `/${prompt.name}${prompt.arguments ? " " + prompt.arguments : ""}`,
                },
              ]
            : prompt.content;
        const content = blocks.map((block) => {
          if (block.type === "text") return block;
          if (block.type === "image")
            return {
              type: "image",
              source: { type: "base64", media_type: block.mimeType, data: block.data },
            };
          if ("text" in block && typeof block.text === "string")
            return { type: "text", text: block.text };
          throw new Error("This attachment type is not supported by the Cage transport");
        });
        if (steering) {
          s.unstartedSteers.add(input.prompt.clientMessageId);
          write(s, {
            type: "user",
            uuid: input.prompt.clientMessageId,
            session_id: s.nativeId,
            priority: "now",
            message: { role: "user", content },
            parent_tool_use_id: null,
          });
          if (input.prompt.clearPendingPermissions)
            for (const id of [...s.permissions.keys()])
              await permission(s, id, {
                behavior: "deny",
                message: "Superseded by the user's new instruction",
                interrupt: false,
              });
          item(s, {
            id: input.prompt.clientMessageId,
            type: "user_message",
            text: content
              .filter((block) => block.type === "text")
              .map((block) => (block as { text: string }).text)
              .join("\n"),
            clientMessageId: input.prompt.clientMessageId,
          });
          emit({
            type: "session.prompt_result",
            sessionId: s.id,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "steer", turnId: s.turnId! },
          });
          return;
        }
        if (!s.child) {
          s.starting = true;
          try {
            await start(s);
          } finally {
            s.starting = false;
          }
        }
        s.contextVersion++;
        s.context.beginTurn();
        s.turnId = randomUUID();
        s.clientMessageId = input.prompt.clientMessageId;
        emit({
          type: "session.prompt_result",
          sessionId: s.id,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: s.turnId },
        });
        emit({ type: "session.turn", sessionId: s.id, turnId: s.turnId, state: "started" });
        item(s, {
          id: input.prompt.clientMessageId,
          type: "user_message",
          text: content
            .filter((b) => b.type === "text")
            .map((b) => (b as { text: string }).text)
            .join("\n"),
          clientMessageId: input.prompt.clientMessageId,
        });
        s.unstartedPrompts.add(input.prompt.clientMessageId);
        write(s, {
          type: "user",
          uuid: input.prompt.clientMessageId,
          session_id: s.nativeId,
          message: { role: "user", content },
          parent_tool_use_id: null,
        });
        s.resume = true;
        emitPersistence(s);
        return;
      }
      if (input.type === "session.permission") {
        await permission(s, input.permissionId, input.response);
        return;
      }
      if (input.type === "session.interrupt") {
        if (s.child && s.turnId) {
          s.interrupting = true;
          const queuedSteers = [...s.unstartedSteers];
          const queuedPrompts = [...s.unstartedPrompts];
          for (const messageUuid of new Set([...queuedSteers, ...queuedPrompts])) {
            write(s, {
              type: "control_request",
              request_id: randomUUID(),
              request: { subtype: "cancel_async_message", message_uuid: messageUuid },
            });
          }
          const interrupt = {
            id: randomUUID(),
            stillQueued: undefined as string[] | undefined,
          };
          s.pendingInterrupt = interrupt;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const idle = new Promise<void>((resolve) => {
            s.onIdle = resolve;
          });
          write(s, {
            type: "control_request",
            request_id: interrupt.id,
            request: { subtype: "interrupt", cancel_queued: true },
          });
          const deadline = new Promise<void>((resolve) => {
            timer = setTimeout(() => resolve(), 8000);
          });
          await Promise.race([idle, deadline]);
          if (timer) clearTimeout(timer);
          if (s.pendingInterrupt === interrupt) s.pendingInterrupt = undefined;
          const uncancelledSteer =
            queuedSteers.length > 0 &&
            (Array.isArray(interrupt.stillQueued)
              ? interrupt.stillQueued.length > 0
              : !s.supportsCancelQueued);
          // Never accept another prompt while a late result from the canceled
          // turn can still arrive and accidentally finish the new turn, or while
          // an unwithdrawn queued steer could keep running behind Paseo's back.
          if (s.turnId || uncancelledSteer) {
            s.closeRequested = true;
            if (s.child) await runtime.terminateProcess(s.child);
            s.child = undefined;
            s.unstartedSteers.clear();
            s.unstartedPrompts.clear();
            finish(s, "canceled");
          }
        }
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      if (input.type === "session.close") {
        s.closeRequested = true;
        if (s.child) await runtime.terminateProcess(s.child);
        finish(s, "canceled");
        await releasePaseoMcp(s);
        await s.writes;
        sessions.delete(s.id);
        emit({ type: "session.closed", sessionId: s.id });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      throw new Error(`Unsupported operation ${input.type}`);
    } catch (error) {
      if ("requestId" in input)
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: String(error) },
        });
      else if (input.type === "session.prompt")
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "failed", error: { message: String(error) } },
        });
      else throw error;
    }
  }
  return {
    version: 1,
    capabilities,
    send,
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      for (const s of sessions.values()) {
        s.closeRequested = true;
        if (s.child) await runtime.terminateProcess(s.child);
        finish(s, "canceled");
        await releasePaseoMcp(s);
        await s.writes;
      }
      sessions.clear();
      listeners.clear();
    },
  };
}
