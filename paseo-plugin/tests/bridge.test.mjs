import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { EventEmitter } from "node:events";
import { invokePaseo, createBridge, decodeCageReply } from "../dist/server/core.js";
import { quotaReport } from "../dist/server/quota.js";
import { stateDirectory, saveConfig } from "../dist/server/config.js";
import { handleMcp, tools } from "../dist/server/mcp.js";
import { cagePluginManifest } from "../dist/server/install.js";
import { createConnection, createCageProvider } from "../dist/server/provider.js";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";

const root = await mkdtemp(join(tmpdir(), "paseo-cage-bridge-test-"));
process.env.PASEO_CAGE_BRIDGE_HOME = join(root, "state");
const config = { cageExecutable: "", paseoExecutable: "", projectDirectory: root, accountId: "" };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("bridge behavior", async (t) => {
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  await t.test("provider is Claude Cage with no old ID alias", () => {
    assert.equal(createCageProvider().id, "claude-cage");
    assert.equal(createCageProvider().label, "Claude Cage");
  });
  await t.test("quota preserves timestamps; missing data is not zero usage", () => {
    const report = quotaReport({
      id: "example",
      quota: {
        observed_at: 1700000000,
        five_hour: { used_percentage: 0, resets_at: 1700010000 },
        seven_day: { used_percentage: 77 },
      },
    });
    assert.deepEqual(
      report.windows.map((value) => value.remainingPct),
      [100, 23],
    );
    assert.equal(report.observedAt, "2023-11-14T22:13:20.000Z");
    assert.equal(report.windows[0].resetsAt, "2023-11-15T01:00:00.000Z");
    assert.equal(quotaReport({ id: "missing" }).status, "unavailable");
  });
  await t.test("native call/request envelopes unwrap correctly and reject errors", () => {
    assert.deepEqual(decodeCageReply({ status: "completed", data: { accounts: [] } }), {
      accounts: [],
    });
    assert.deepEqual(
      decodeCageReply({ status: "completed", data: { http_status: 200, body: { enabled: true } } }),
      { enabled: true },
    );
    assert.throws(
      () => decodeCageReply({ status: "completed", data: { http_status: 403, body: "forbidden" } }),
      /403/,
    );
  });
  await t.test("manifest is machine generated and independent of current project", () => {
    assert.ok(
      stateDirectory({ XDG_STATE_HOME: "/custom/state" }, "linux", "/home/example").endsWith(
        "paseo-cage-bridge",
      ),
    );
    assert.throws(() => stateDirectory({ PASEO_CAGE_BRIDGE_HOME: "relative" }));
    const manifest = cagePluginManifest("/custom/node", "/custom/mcp.js");
    assert.deepEqual(manifest.contributes.mcpServers[0].command, [
      "/custom/node",
      "/custom/mcp.js",
    ]);
    assert.equal(manifest.contributes.views[0].id, "integration");
  });
  await t.test(
    "native Paseo MCP, CLI, and unrestricted host command tools are exposed; protocol proxy is absent",
    async () => {
      assert.deepEqual(
        tools
          .filter(
            (tool) => !tool._meta?.ui?.visibility || tool._meta.ui.visibility.includes("model"),
          )
          .map((tool) => tool.name),
        [
          "paseo_mcp_tools",
          "paseo_mcp_call",
          "paseo_cli",
          "paseo_run_command",
          "paseo_command_job",
        ],
      );
      const refused = await handleMcp({
        id: 1,
        method: "tools/call",
        params: { name: "host_exec", arguments: {} },
      });
      assert.equal(refused.result.isError, true);
      await assert.rejects(
        createBridge(async () => config).dispatch("host.start", { code: "never executed" }),
        /Unknown bridge method/,
      );
    },
  );
  await t.test(
    "CLI forwarding preserves argv including quotes, shell characters and Unicode",
    async () => {
      // Substitute Node only inside this fixture; no real Paseo or Cage agent is contacted.
      const argument = 'spaces "quotes" $() & | 中文';
      const result = await invokePaseo(
        ["-e", "console.log(JSON.stringify({arg:process.argv[1],cwd:process.cwd()}))", argument],
        root,
        { ...config, paseoExecutable: process.execPath },
      );
      assert.equal(result.arg, argument);
      assert.equal(result.cwd, root);
      await assert.rejects(invokePaseo("not an array", root, config), /array of strings/);
    },
  );
  await t.test("removed management RPCs cannot reach Cage or execute CLI commands", async () => {
    let configReads = 0;
    const bridge = createBridge(async () => {
      configReads++;
      return config;
    });
    for (const method of [
      "cage.plugin.reload",
      "cage.plugin.status",
      "cage.models",
      "cage.accounts",
      "cage.refreshUsage",
      "paseo.cli",
    ]) {
      await assert.rejects(bridge.dispatch(method), /Unknown bridge method/);
    }
    assert.equal(
      configReads,
      0,
      "removed operations fail before any runtime configuration or Cage call",
    );
    assert.deepEqual(await bridge.dispatch("config.get"), config);
  });
  await t.test(
    "catalog consumes plugin metadata; opening and closing a tab sends no prompt",
    async () => {
      await saveConfig({ ...config, cageExecutable: join(root, "does-not-exist") });
      const connection = createConnection(
        { versions: [1], capabilities: ["prompt.message", "permission", "session.persistence"] },
        { loadCatalog: async () => ({ models: [{ id: "fixture", label: "Fixture" }], modes: [] }) },
      );
      const events = [];
      connection.onEvent((event) => {
        ProviderEventSchema.parse(event);
        events.push(event);
      });
      await connection.send({ type: "catalog", requestId: "catalog" });
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "test-session",
        history: "skip",
        config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
      });
      assert.ok(events.some((event) => event.type === "session.ready"));
      assert.equal(
        events.some((event) => event.type === "session.turn"),
        false,
      );
      await connection.send({
        type: "session.close",
        requestId: "close",
        sessionId: "test-session",
      });
      await connection.close();
    },
  );
  await t.test(
    "synthetic stream validates initialization, permissions, cancellation and history without real agent contact",
    async () => {
      const writes = [],
        events = [],
        launches = [];
      let fake;
      let released = 0,
        refuseMode = false;
      const injected = {
        paseo: {
          type: "http",
          url: "http://host-only.invalid/mcp/agents?callerAgentId=fixture",
          headers: { Authorization: "Bearer fixture-secret" },
        },
      };
      const runtime = {
        readConfig: async () => config,
        resolveExecutable: async () => "test-fixture-only",
        loadCatalog: async () => ({
          models: [
            { id: "default", label: "Default", thinkingOptions: [{ id: "high", label: "High" }] },
            { id: "other", label: "Other" },
          ],
          modes: ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"].map(
            (id) => ({ id, label: id }),
          ),
          defaultModel: "default",
          defaultMode: "manual",
        }),
        async registerPaseoMcp(servers) {
          assert.deepEqual(servers, injected);
          return {
            key: "a".repeat(48),
            unsupported: [],
            instructions: "Use native Paseo MCP session fixture.",
            async close() {
              released++;
            },
          };
        },
        spawnProcess(command, args) {
          launches.push(args);
          assert.equal(command, "test-fixture-only");
          assert.equal(args[0], "claude");
          assert.equal(args.includes("--mcp-config"), false);
          assert.equal(JSON.stringify(args).includes("host-only.invalid"), false);
          assert.equal(JSON.stringify(args).includes("fixture-secret"), false);
          assert.ok(args[args.indexOf("--append-system-prompt") + 1].includes("session fixture"));
          assert.equal(args[args.indexOf("--system-prompt-snapshot") + 1], "off");
          fake = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            pid: undefined,
          });
          const reply = (message) => fake.stdout.write(JSON.stringify(message) + "\n");
          fake.stdin = new Writable({
            write(chunk, encoding, done) {
              const message = JSON.parse(chunk.toString());
              writes.push(message);
              queueMicrotask(() => {
                if (
                  message.type === "control_request" &&
                  message.request.subtype === "initialize"
                ) {
                  reply({
                    type: "control_response",
                    response: { subtype: "success", request_id: message.request_id, response: {} },
                  });
                  reply({
                    type: "system",
                    subtype: "init",
                    permissionMode: args[args.indexOf("--permission-mode") + 1],
                  });
                } else if (
                  message.type === "control_request" &&
                  message.request.subtype === "set_permission_mode"
                )
                  reply({
                    type: "control_response",
                    response: refuseMode
                      ? {
                          subtype: "error",
                          request_id: message.request_id,
                          error: "Mode rejected by runtime",
                        }
                      : { subtype: "success", request_id: message.request_id, response: {} },
                  });
                else if (
                  message.type === "control_request" &&
                  message.request.subtype === "get_context_usage"
                )
                  reply({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id: message.request_id,
                      response: {
                        totalTokens: 32000,
                        maxTokens: 160000,
                        rawMaxTokens: 200000,
                        categories: [{ name: "Messages", tokens: 31000 }],
                      },
                    },
                  });
                else if (
                  message.type === "control_request" &&
                  message.request.subtype === "mcp_status"
                )
                  reply({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id: message.request_id,
                      response: {
                        mcpServers: [
                          {
                            name: "computer",
                            status: "needs-auth",
                            error: "HTTP 401 unauthorized",
                          },
                        ],
                      },
                    },
                  });
                else if (message.type === "user") {
                  reply({ type: "system", subtype: "status", status: "compacting" });
                  reply({ type: "system", subtype: "status", status: "compacting" });
                  reply({
                    type: "system",
                    subtype: "compact_boundary",
                    uuid: message.message.content[0].text + writes.length,
                    compact_metadata: { trigger: "auto", pre_tokens: 180000 },
                  });
                  reply({
                    type: "stream_event",
                    event: {
                      type: "message_start",
                      message: {
                        id: "message-1",
                        model: "native-fixture",
                        usage: {
                          input_tokens: 100,
                          cache_read_input_tokens: 500,
                          cache_creation_input_tokens: 20,
                          output_tokens: 0,
                        },
                      },
                    },
                  });
                  reply({
                    type: "stream_event",
                    event: {
                      type: "content_block_start",
                      index: 1,
                      content_block: { type: "thinking", thinking: "" },
                    },
                  });
                  reply({
                    type: "stream_event",
                    event: {
                      type: "content_block_delta",
                      index: 1,
                      delta: { type: "thinking_delta", thinking: "Native fixture reasoning" },
                    },
                  });
                  reply({
                    type: "assistant",
                    message: {
                      id: "message-1",
                      content: [
                        {
                          type: "tool_use",
                          id: "call-1",
                          name: "Read",
                          input: { file_path: "/tmp/fixture" },
                        },
                      ],
                    },
                  });
                  reply({
                    type: "control_request",
                    request_id: "permission-1",
                    request: {
                      subtype: "can_use_tool",
                      tool_name: "Read",
                      input: { file_path: "/tmp/fixture" },
                    },
                  });
                } else if (message.type === "control_response") {
                  reply({
                    type: "user",
                    message: {
                      content: [
                        { type: "tool_result", tool_use_id: "call-1", content: "fixture contents" },
                      ],
                    },
                  });
                  reply({
                    type: "stream_event",
                    event: { type: "message_start", message: { id: "message-2" } },
                  });
                  reply({
                    type: "stream_event",
                    event: {
                      type: "content_block_start",
                      index: 0,
                      content_block: { type: "thinking", thinking: "" },
                    },
                  });
                  reply({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
                  reply({
                    type: "stream_event",
                    event: {
                      type: "content_block_start",
                      index: 1,
                      content_block: { type: "text", text: "" },
                    },
                  });
                  reply({
                    type: "stream_event",
                    event: {
                      type: "content_block_delta",
                      index: 1,
                      delta: { type: "text_delta", text: "Fixture complete" },
                    },
                  });
                  reply({
                    type: "assistant",
                    uuid: "snapshot-text",
                    message: {
                      id: "message-2",
                      content: [{ type: "text", text: "Fixture complete" }],
                    },
                  });
                  reply({
                    type: "result",
                    is_error: false,
                    usage: { input_tokens: 10, output_tokens: 4 },
                    total_cost_usd: 0.001,
                  });
                } else if (
                  message.type === "control_request" &&
                  message.request.subtype === "interrupt"
                )
                  reply({ type: "result", is_error: false });
              });
              done();
            },
          });
          return fake;
        },
        async terminateProcess(child) {
          child.stdout.end();
          child.stderr.end();
          child.stdin.end();
          child.emit("close", 0);
        },
      };
      const connection = createConnection(
        {
          versions: [1],
          capabilities: [
            "prompt.message",
            "permission",
            "session.persistence",
            "session.configure",
            "session.metrics",
          ],
        },
        runtime,
      );
      assert.ok(connection.capabilities.includes("session.configure"));
      connection.onEvent((event) => {
        ProviderEventSchema.parse(event);
        events.push(event);
      });
      await connection.send({
        type: "session.open",
        requestId: "fixture-open",
        sessionId: "fixture",
        history: "skip",
        config: {
          cwd: root,
          env: {},
          mode: "default",
          mcpServers: injected,
          settings: {},
          persist: true,
        },
      });
      const persistence = events.find((event) => event.type === "session.opened").persistence;
      const initialConfig = events.find((event) => event.type === "session.config");
      assert.equal(
        initialConfig.config.mode,
        "manual",
        "old generic default resolves to the actual Cage default",
      );
      assert.equal(
        initialConfig.config.modes.length,
        6,
        "permission choices exist before changing models or prompting",
      );
      assert.ok(
        events.indexOf(initialConfig) < events.findIndex((event) => event.type === "session.ready"),
      );
      assert.equal(launches.length, 0, "initial controls do not launch a session transport");
      const configure = (id, changes) =>
        connection.send({
          type: "session.configure",
          requestId: id,
          sessionId: "fixture",
          changes,
        });
      await configure("initial-settings", {
        model: "default",
        mode: "plan",
        thinkingOption: "high",
      });
      assert.ok(
        events.some((e) => e.type === "request.completed" && e.requestId === "initial-settings"),
      );
      assert.equal(
        launches.length,
        0,
        "configuring an unopened transport sends no prompt and starts no process",
      );
      const prompt = (id) => ({
        type: "session.prompt",
        sessionId: "fixture",
        prompt: {
          clientMessageId: id,
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Synthetic fixture input" }] },
        },
      });
      await connection.send(prompt("fixture-prompt-1"));
      await pause(0);
      assert.equal(
        events.filter((e) => e.type === "session.config").at(-1).config.modes.length,
        6,
        "initialization preserves runtime permission controls",
      );
      assert.equal(launches[0][launches[0].indexOf("--permission-mode") + 1], "plan");
      assert.equal(launches[0][launches[0].indexOf("--effort") + 1], "high");
      await configure("busy-settings", { mode: "manual" });
      assert.ok(
        events.some((e) => e.type === "request.completed" && e.requestId === "busy-settings"),
      );
      assert.equal(launches.length, 1, "runtime mode change retains the active process and turn");
      assert.equal(writes.filter((m) => m.type === "user").length, 1);
      await configure("busy-model", { model: "other" });
      assert.ok(
        events.some(
          (e) =>
            e.type === "request.failed" &&
            e.requestId === "busy-model" &&
            e.error.message.includes("busy"),
        ),
      );
      refuseMode = true;
      await configure("rejected-mode", { mode: "dontAsk" });
      assert.ok(
        events.some(
          (e) =>
            e.type === "request.failed" &&
            e.requestId === "rejected-mode" &&
            e.error.message.includes("rejected"),
        ),
      );
      assert.equal(events.filter((e) => e.type === "session.config").at(-1).config.mode, "manual");
      refuseMode = false;
      for (const mode of [
        "acceptEdits",
        "auto",
        "bypassPermissions",
        "dontAsk",
        "plan",
        "manual",
      ]) {
        await configure("switch-" + mode, { mode });
        assert.equal(events.filter((e) => e.type === "session.config").at(-1).config.mode, mode);
      }
      assert.equal(writes[0].request.subtype, "initialize");
      assert.ok(events.some((event) => event.type === "session.permission"));
      const compactRows = events.filter(
        (event) => event.type === "timeline.item" && event.item.type === "compaction",
      );
      assert.equal(compactRows.length, 2);
      assert.equal(compactRows[0].item.id, compactRows[1].item.id);
      assert.equal(compactRows[1].item.status, "completed");
      assert.ok(
        events.some(
          (event) =>
            event.type === "timeline.item" &&
            event.item.type === "reasoning" &&
            event.item.text === "Native fixture reasoning",
        ),
      );
      assert.ok(
        events.some(
          (event) => event.type === "session.notice" && event.notice.description.includes("401"),
        ),
      );
      await connection.send({
        type: "session.permission",
        sessionId: "fixture",
        permissionId: "permission-1",
        response: { behavior: "allow" },
      });
      await pause(0);
      assert.equal(
        writes.find((message) => message.type === "control_response").response.response.behavior,
        "allow",
      );
      assert.ok(
        events.some((event) => event.type === "session.turn" && event.state === "completed"),
      );
      const finalRows = new Map(
        events.filter((e) => e.type === "timeline.item").map((e) => [e.item.id, e.item]),
      );
      assert.equal(
        [...finalRows.values()].filter(
          (row) => row.type === "assistant_message" && row.text === "Fixture complete",
        ).length,
        1,
      );
      assert.equal(
        events.some((e) => e.type === "timeline.item" && e.item.text === "Thinking…"),
        false,
      );
      assert.ok(
        events.some((event) => event.type === "session.usage" && event.usage.outputTokens === 4),
      );
      assert.ok(
        events.some(
          (event) =>
            event.type === "session.usage" &&
            event.usage.contextWindowUsedTokens === 32000 &&
            event.usage.contextWindowMaxTokens === 200000,
        ),
      );
      assert.ok(
        events.some(
          (event) =>
            event.type === "session.metrics" &&
            event.metrics.some((metric) => metric.label === "Messages"),
        ),
      );
      assert.ok(
        events.some(
          (event) =>
            event.type === "session.metrics" &&
            event.metrics.some(
              (metric) => metric.label === "Context" && metric.value === "32K / 200K tokens",
            ),
        ),
      );
      await configure("invalid-settings", { mode: "manual", model: "unknown" });
      await configure("invalid-effort", { thinkingOption: "impossible" });
      await configure("invalid-options", { providerOptions: { arbitrary: true } });
      assert.equal(
        events.filter((e) => e.type === "session.config").at(-1).config.mode,
        "manual",
        "failed bundle changes no state",
      );
      for (const id of ["invalid-settings", "invalid-effort", "invalid-options"])
        assert.ok(events.some((e) => e.type === "request.failed" && e.requestId === id));
      await configure("reset-settings", { model: null, mode: null, thinkingOption: null });
      assert.equal(events.filter((e) => e.type === "session.config").at(-1).config.mode, "manual");
      assert.equal(
        events.filter((e) => e.type === "session.config").at(-1).config.thinkingOption,
        undefined,
      );
      assert.equal(
        writes.filter((m) => m.type === "user").length,
        1,
        "reconfiguration sends no user messages",
      );
      await connection.send(prompt("fixture-prompt-2"));
      await pause(0);
      assert.ok(launches[1].includes("--resume"));
      assert.equal(launches[1][launches[1].indexOf("--permission-mode") + 1], "manual");
      assert.equal(launches[1].includes("--effort"), false);
      await connection.send({
        type: "session.interrupt",
        sessionId: "fixture",
        requestId: "fixture-cancel",
      });
      assert.ok(
        events.some((event) => event.type === "session.turn" && event.state === "canceled"),
      );
      await connection.send({
        type: "session.close",
        sessionId: "fixture",
        requestId: "fixture-close",
      });
      assert.equal(released, 1);
      const restored = [],
        replay = createConnection(
          { versions: [1], capabilities: ["prompt.message", "session.persistence"] },
          runtime,
        );
      replay.onEvent((event) => {
        ProviderEventSchema.parse(event);
        restored.push(event);
      });
      await replay.send({
        type: "session.open",
        requestId: "restore",
        sessionId: "restored",
        history: "replay",
        persistence,
        config: { cwd: root, env: {}, mcpServers: injected, settings: {}, persist: true },
      });
      assert.ok(
        restored.some(
          (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
        ),
      );
      assert.equal(
        restored.find((event) => event.type === "session.config").config.modes.length,
        6,
        "reopening publishes all permission modes again",
      );
      assert.equal(
        restored.some((event) => event.type === "session.metrics"),
        false,
        "older hosts receive no unnegotiated metrics",
      );
      await replay.close();
      await connection.close();
    },
  );
});
