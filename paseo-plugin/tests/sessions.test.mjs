import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readCageRecord,
  listCageSessions,
  importedRows,
  validateImport,
} from "../dist/server/sessions.js";
import { createConnection } from "../dist/server/provider.js";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";

const cageId = "11111111-1111-4111-8111-111111111111",
  nativeId = "22222222-2222-4222-8222-222222222222";
const record = {
  id: cageId,
  cli_id: nativeId,
  workspace: "C:\\Projects\\Example",
  launcher: "claude",
  account: { ID: "original-account" },
  title: "Native title",
  archived: true,
  turns: [
    {
      id: "first",
      prompt: "Original prompt",
      text: "Original reply",
      tools: [{ id: "read", name: "Read", detail: "src/app.dart", status: "completed" }],
    },
  ],
};

test("native Cage listing includes archived sessions with exact CLI/account binding and filters cwd/query/limit", async () => {
  const calls = [];
  const runtime = {
    readConfig: async () => ({}),
    readCageRecord: async () => ({ ...record, terminal_running: true }),
    cageJson: async (_, args) => {
      calls.push(args);
      return {
        sessions: args.at(-1).includes("archived=true")
          ? [{ ...record, account_id: "original-account", updated_at: "2026-11-30T00:00:00Z" }]
          : [],
        notice: "",
      };
    },
  };
  const sessions = await listCageSessions({ cwd: "c:/projects/example", query: "Native" }, runtime);
  assert.equal(
    sessions.length,
    1,
    "stale durable terminal_running does not override the live Cage state",
  );
  assert.deepEqual(sessions[0].persistence.data, {
    nativeId,
    accountId: "original-account",
    cageSessionId: cageId,
    started: true,
  });
  assert.equal(sessions[0].description, "Archived in Cage");
  assert.ok(
    calls.every((args) => args[2] === "GET"),
    "listing never restores archives or sends messages",
  );
  assert.equal((await listCageSessions({ cwd: "C:/Projects/Other" }, runtime)).length, 0);
  assert.equal((await listCageSessions({ query: "unmatched" }, runtime)).length, 0);
  assert.equal((await listCageSessions({ limit: 0 }, runtime)).length, 0);
  await assert.rejects(
    listCageSessions(
      {},
      { ...runtime, cageJson: async () => ({ sessions: [], notice: "Discovery unavailable" }) },
    ),
    /Discovery unavailable/,
  );
});

test("Cage record reader validates IDs, preserves transcript tools, and rejects unsafe imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage-record-"));
  try {
    await mkdir(join(root, "mobile-cli-sessions"));
    await writeFile(join(root, "mobile-cli-sessions", cageId + ".json"), JSON.stringify(record));
    assert.equal((await readCageRecord(cageId, root)).cli_id, nativeId);
    await assert.rejects(readCageRecord("../credentials", root), /Invalid Cage session ID/);
    validateImport(record, "c:/projects/example");
    assert.throws(() => validateImport(record, "C:/Other"), /working directory/);
    assert.throws(
      () => validateImport({ ...record, running: true }, record.workspace),
      /still running/,
    );
    assert.throws(
      () => validateImport({ ...record, launcher: "ccs other" }, record.workspace),
      /native Claude/,
    );
    assert.throws(
      () => validateImport({ ...record, switch: { phase: "starting" } }, record.workspace),
      /switching/,
    );
    const rows = importedRows(record);
    assert.deepEqual(
      rows.map((row) => row.type),
      ["user_message", "tool_call", "assistant_message"],
    );
    assert.equal(rows[1].detail.text, "src/app.dart");
    for (const item of rows)
      ProviderEventSchema.parse({ type: "timeline.item", sessionId: "fixture", item });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Paseo provider imports original history without launching Cage and retains native resume identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage-import-"));
  process.env.PASEO_CAGE_BRIDGE_HOME = root;
  const binding = { nativeId, accountId: "original-account", cageSessionId: cageId, started: true };
  let launches = 0;
  const connection = createConnection(
    { versions: [1], capabilities: ["session.list", "session.persistence"] },
    {
      readConfig: async () => ({ accountId: "different-current-account" }),
      loadCatalog: async () => ({
        models: [],
        modes: [{ id: "manual", label: "Manual" }],
        defaultMode: "manual",
      }),
      listCageSessions: async () => [
        { cwd: record.workspace, persistence: { version: 1, data: binding } },
      ],
      loadCageSession: async () => ({
        ...binding,
        title: record.title,
        rows: importedRows(record),
        truncated: true,
      }),
      spawnProcess: () => {
        launches++;
        throw new Error("No process may start during import");
      },
    },
  );
  const events = [];
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  try {
    await connection.send({ type: "sessions", requestId: "listing" });
    const persistence = events.find((event) => event.type === "sessions").sessions[0].persistence;
    await connection.send({
      type: "session.open",
      requestId: "import",
      sessionId: "imported",
      persistence,
      history: "replay",
      config: { cwd: record.workspace, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    assert.equal(launches, 0);
    assert.equal(
      events.find((event) => event.type === "session.opened").persistence.data.accountId,
      "original-account",
    );
    assert.equal(
      events.find((event) => event.type === "session.opened").persistence.data.nativeId,
      nativeId,
    );
    assert.ok(
      events.some(
        (event) => event.type === "timeline.item" && event.item.text === "Original reply",
      ),
    );
    assert.ok(
      events.some(
        (event) => event.type === "session.notice" && event.notice.id === "cage-import-truncated",
      ),
    );
    assert.ok(
      events.findIndex((event) => event.type === "timeline.item") <
        events.findIndex((event) => event.type === "session.ready"),
    );
    assert.equal(
      events.some((event) => event.type === "session.turn"),
      false,
    );
  } finally {
    await connection.close();
    await rm(root, { recursive: true, force: true });
  }
});
