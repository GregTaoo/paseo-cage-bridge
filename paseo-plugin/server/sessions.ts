import { homedir } from "node:os";
import { dirname, join, resolve, win32, posix } from "node:path";
import { readFile, stat } from "node:fs/promises";
import type {
  ProviderSessionSummary,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { readConfig } from "./config.js";
import { cageJson } from "./cage-cli.js";
import { toolItem, toolResult } from "./timeline.js";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;
function sameDirectory(a: string, b: string) {
  return /^[a-z]:[\\/]/iu.test(a)
    ? win32.resolve(a).toLowerCase() === win32.resolve(b).toLowerCase()
    : posix.resolve(a) === posix.resolve(b);
}
export function cageProfile(env = process.env, home = homedir()) {
  return env.CLAUDE_CAGE_CONFIG
    ? dirname(resolve(env.CLAUDE_CAGE_CONFIG))
    : join(home, ".claude-cage");
}

/** Read Cage's own mapping, not Claude transcripts, credentials, or login config. */
export async function readCageRecord(id: string, profile = cageProfile()) {
  if (!uuid.test(id)) throw new Error("Invalid Cage session ID");
  const path = join(profile, "mobile-cli-sessions", id + ".json");
  const info = await stat(path);
  if (!info.isFile() || info.size > 4 * 1024 * 1024)
    throw new Error("Cage session record is too large or not a file");
  const record = JSON.parse(await readFile(path, "utf8"));
  if (
    record.id !== id ||
    !uuid.test(record.cli_id) ||
    typeof record.workspace !== "string" ||
    !Array.isArray(record.turns)
  )
    throw new Error("Cage returned an unsupported session record");
  if (record.purged || record.deleted || record.deleting)
    throw new Error("Cage session is deleted or being removed");
  return record;
}

export function importedRows(record: any): ProviderTimelineItem[] {
  const rows: ProviderTimelineItem[] = [];
  for (const [index, turn] of record.turns.entries()) {
    const id = `cage:${record.id}:${turn.id || index}`;
    if (typeof turn.prompt === "string" && turn.prompt)
      rows.push({ id: `${id}:user`, type: "user_message", text: turn.prompt });
    for (const [toolIndex, tool] of (Array.isArray(turn.tools) ? turn.tools : []).entries()) {
      if (typeof tool.name !== "string") continue;
      let row = toolItem(
        { id: `${id}:tool:${tool.id || toolIndex}`, name: tool.name, input: tool.input ?? {} },
        record.workspace,
      );
      if (row.type !== "tool_call") continue;
      const text = typeof tool.detail === "string" ? tool.detail : undefined;
      if (text) row = { ...row, detail: { type: "plain_text", text, label: tool.name } };
      if (row.type === "tool_call")
        rows.push(toolResult(row, { content: text ?? "", is_error: tool.status === "failed" }));
    }
    if (typeof turn.text === "string" && turn.text)
      rows.push({ id: `${id}:assistant`, type: "assistant_message", text: turn.text });
    if (turn.error) rows.push({ id: `${id}:error`, type: "error", message: String(turn.error) });
  }
  return rows;
}

export function importBinding(record: any) {
  return {
    nativeId: record.cli_id as string,
    accountId: String(record.account?.ID ?? ""),
    cageSessionId: record.id as string,
    started: true,
  };
}
export function validateImport(record: any, cwd: string) {
  if (!sameDirectory(record.workspace, cwd))
    throw new Error("Import working directory must match the original Cage workspace");
  if (record.running || record.terminal_running || record.active || record.paused)
    throw new Error("This Cage session is still running; stop it in Cage before importing");
  if (record.switch && !["completed", "failed"].includes(record.switch.phase))
    throw new Error("Cage is switching this session's account; wait before importing");
  if (record.launcher && record.launcher !== "claude")
    throw new Error("Only Cage's native Claude sessions can be imported");
}

const defaults = { readConfig, cageJson, readCageRecord };
function withLiveState(record: any, summary: any) {
  // Durable records can retain the old terminal_running marker after shutdown.
  // Cage's current summary is authoritative about whether the original is busy.
  return {
    ...record,
    running: Boolean(summary.running),
    terminal_running: Boolean(summary.running),
    active: Boolean(summary.active),
    paused: Boolean(summary.paused),
  };
}
export async function listCageSessions(
  options: { cwd?: string; query?: string; limit?: number } = {},
  overrides: Partial<typeof defaults> = {},
): Promise<ProviderSessionSummary[]> {
  const runtime = { ...defaults, ...overrides },
    config = await runtime.readConfig();
  const summaries: ProviderSessionSummary[] = [];
  for (const suffix of ["", "?archived=true"]) {
    const data = await runtime.cageJson(config, [
      "agent",
      "request",
      "GET",
      `/api/cli/sessions${suffix}`,
    ]);
    if (!Array.isArray(data.sessions)) throw new Error("Cage did not return a session list");
    if (data.notice) throw new Error(`Cage session discovery: ${data.notice}`);
    for (const session of data.sessions) {
      if (
        !uuid.test(session.id) ||
        typeof session.workspace !== "string" ||
        session.running ||
        session.active ||
        session.paused ||
        session.deleted ||
        session.purged
      )
        continue;
      if (options.cwd && !sameDirectory(session.workspace, options.cwd)) continue;
      if (
        options.query &&
        !`${session.title ?? ""} ${session.id} ${session.workspace}`
          .toLowerCase()
          .includes(options.query.toLowerCase())
      )
        continue;
      const record = withLiveState(await runtime.readCageRecord(session.id), session);
      validateImport(record, session.workspace);
      summaries.push({
        cwd: session.workspace,
        title: session.custom_title || session.title || "Cage session",
        description: session.archived ? "Archived in Cage" : "Cage session",
        ...(session.updated_at ? { updatedAt: session.updated_at } : {}),
        persistence: { version: 1, data: importBinding(record) },
      });
    }
  }
  const unique = [
    ...new Map(summaries.map((value) => [JSON.stringify(value.persistence), value])).values(),
  ];
  return unique
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
    .slice(0, options.limit === undefined ? 100 : Math.max(0, Math.trunc(options.limit)));
}

export async function loadCageSession(id: string, cwd: string) {
  const config = await readConfig();
  let summary;
  for (const suffix of ["", "?archived=true"]) {
    const data = await cageJson(config, ["agent", "request", "GET", `/api/cli/sessions${suffix}`]);
    if (!Array.isArray(data.sessions) || data.notice)
      throw new Error(`Cage session discovery unavailable: ${data.notice || "invalid response"}`);
    summary = data.sessions.find((value: any) => value.id === id);
    if (summary) break;
  }
  if (!summary) throw new Error("Cage no longer lists this session; refresh the import list");
  const record = withLiveState(await readCageRecord(id), summary);
  validateImport(record, cwd);
  return {
    ...importBinding(record),
    title: record.custom_title || record.title,
    rows: importedRows(record),
    truncated: Boolean(
      record.history_truncated || record.turns.some((turn: any) => turn.truncated),
    ),
  };
}
