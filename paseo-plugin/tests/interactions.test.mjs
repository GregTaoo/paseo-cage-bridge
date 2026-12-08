import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createConnection } from "../dist/server/provider.js";
import { permissionRequest, permissionInput } from "../dist/server/permissions.js";
import { BackgroundTasks } from "../dist/server/background.js";
import { commandsFromMetadata } from "../dist/server/catalog.js";
import { toolItem, toolResult, todoItem } from "../dist/server/timeline.js";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";

test("question answers map UI headers to full question text and strip UI-only fields", () => {
  const request = {
    tool_name: "AskUserQuestion",
    input: {
      questions: [
        {
          header: "Target",
          question: "Which platform?",
          options: [{ label: "Flutter", description: "Mobile" }],
          multiSelect: false,
        },
      ],
    },
  };
  const card = permissionRequest("question", request);
  assert.equal(card.kind, "question");
  assert.equal(card.title, "Which platform?");
  assert.equal(card.input.questions[0].allowOther, true);
  const answer = permissionInput(request, { answers: { Target: "Flutter" } });
  assert.deepEqual(answer.answers, { "Which platform?": "Flutter" });
  assert.equal("allowOther" in answer.questions[0], false);
  assert.throws(() => permissionInput(request, {}), /answer is required/);
  const plan = permissionRequest("plan", {
    tool_name: "ExitPlanMode",
    input: { plan: "Implement feature" },
  });
  assert.equal(plan.kind, "plan");
  assert.equal(plan.detail.text, "Implement feature");
  assert.equal(plan.actions[0].intent, "implement_resume");
});

test("background native task lifecycle protects idle cleanup and renders progress/results", () => {
  const tasks = new BackgroundTasks();
  const start = tasks.receive({
    type: "system",
    subtype: "task_started",
    task_id: "task-1",
    tool_use_id: "agent-tool",
    description: "Research",
  });
  assert.equal(tasks.active.size, 1);
  assert.equal(start[0].id, "agent-tool");
  const progress = tasks.receive({
    type: "system",
    subtype: "task_progress",
    task_id: "task-1",
    last_tool_name: "Grep",
  });
  assert.equal(progress[0].detail.log, "Current tool: Grep");
  const done = tasks.receive({
    type: "system",
    subtype: "task_notification",
    task_id: "task-1",
    status: "completed",
    summary: "Found results",
  });
  assert.equal(tasks.active.size, 0);
  assert.equal(done[0].status, "completed");
  tasks.receive({ type: "system", subtype: "task_started" });
  assert.equal(tasks.unknown, true);
  tasks.receive({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  assert.equal(tasks.unknown, false);
  for (const item of [...start, ...progress, ...done])
    ProviderEventSchema.parse({ type: "timeline.item", sessionId: "fixture", item });
});

test("native search, fetch, host command, todos and agents have structured cards", () => {
  const cases = [
    ["Grep", { pattern: "test" }, "search"],
    ["Glob", { pattern: "*.dart" }, "search"],
    ["WebSearch", { query: "Flutter" }, "search"],
    ["WebFetch", { url: "https://example.com", prompt: "Read" }, "fetch"],
    ["Agent", { description: "Review", subagent_type: "reviewer" }, "sub_agent"],
    ["mcp__computer__run_command", { command: "flutter test", dir: "/host" }, "shell"],
    ["mcp__computer__paseo_run_command", { command: "git status", dir: "/host" }, "shell"],
    ["mcp__computer__paseo_run_command", { commandFile: "/host/cmd.txt", dir: "/host" }, "shell"],
  ];
  for (const [name, input, type] of cases) {
    const call = toolItem({ id: name, name, input }, "/project");
    assert.equal(call.detail.type, type);
    const result = toolResult(call, { content: "result" });
    ProviderEventSchema.parse({ type: "timeline.item", sessionId: "fixture", item: result });
  }
  const todos = todoItem({
    name: "TodoWrite",
    input: { todos: [{ content: "Fix", status: "in_progress", activeForm: "Fixing" }] },
  });
  assert.equal(todos.items[0].status, "in_progress");
  assert.deepEqual(
    commandsFromMetadata({
      commands: [{ name: "compact", description: "Compact" }, { name: "bad\ncommand" }],
    }).map((command) => command.name),
    ["compact"],
  );
});

test("Cage protocol handles command discovery, in-flight steering, child results and runtime cleanup without real agent contact", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage-interactions-"));
  process.env.PASEO_CAGE_BRIDGE_HOME = root;
  const events = [],
    writes = [],
    launches = [];
  let child;
  const sendFrame = (frame) => child.stdout.write(JSON.stringify(frame) + "\n");
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const connection = createConnection(
    {
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.command",
        "prompt.steer",
        "permission",
        "session.persistence",
        "session.can_stop_runtime",
      ],
    },
    {
      readConfig: async () => ({ accountId: "", cageExecutable: "" }),
      resolveExecutable: async () => "fixture-cage",
      loadCatalog: async () => ({
        models: [
          { id: "model-a", label: "A" },
          { id: "model-b", label: "B" },
        ],
        defaultModel: "model-a",
        modes: [{ id: "manual", label: "Manual" }],
        commands: [{ name: "compact", description: "Compact current context" }],
      }),
      spawnProcess(command, args, options) {
        launches.push({ command, args, options });
        child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        child.stdin = new Writable({
          write(chunk, encoding, done) {
            const message = JSON.parse(chunk);
            writes.push(message);
            if (message.type === "control_request")
              queueMicrotask(() =>
                sendFrame({
                  type: "control_response",
                  response:
                    message.request.subtype === "set_model"
                      ? { subtype: "success", request_id: message.request_id, response: {} }
                      : message.request.subtype === "initialize"
                        ? {
                            subtype: "success",
                            request_id: message.request_id,
                            response: {
                              commands: [{ name: "compact", description: "Native compact" }],
                            },
                          }
                        : {
                            subtype: "error",
                            request_id: message.request_id,
                            error: "Unsupported fixture control",
                          },
                }),
              );
            done();
          },
        });
        return child;
      },
      terminateProcess: async (process) => {
        process.stdin.end();
        process.stdout.end();
        process.stderr.end();
        process.emit("close", 0);
      },
    },
  );
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  const prompt = (id, input, delivery = "auto") =>
    connection.send({
      type: "session.prompt",
      sessionId: "fixture",
      prompt: { clientMessageId: id, delivery, input },
    });
  const safeToStop = async (id) => {
    await connection.send({
      type: "session.can_stop_runtime",
      sessionId: "fixture",
      requestId: id,
    });
    return events.find(
      (event) => event.type === "session.can_stop_runtime" && event.requestId === id,
    ).canStop;
  };
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "fixture",
      history: "skip",
      config: {
        cwd: root,
        env: { FIXTURE_ENV: "preserved" },
        mcpServers: {},
        settings: {},
        persist: true,
      },
    });
    assert.equal(launches.length, 0);
    assert.ok(
      events.some(
        (event) => event.type === "session.commands" && event.commands[0]?.name === "compact",
      ),
    );
    await prompt("start", { type: "message", content: [{ type: "text", text: "Synthetic" }] });
    const imageData =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=";
    sendFrame({
      type: "assistant",
      message: {
        id: "image-fixture",
        content: [
          {
            type: "tool_use",
            id: "read-image",
            name: "Read",
            input: { file_path: "/vm/image.png" },
          },
        ],
      },
    });
    const resultFrame = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "read-image",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: imageData },
              },
            ],
          },
        ],
      },
    };
    sendFrame(resultFrame);
    sendFrame(resultFrame);
    const imageId = "tool-image:read-image:0";
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        events.some((event) => event.item?.id === imageId && event.item.text.includes("![Image]"))
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const imageEvents = events.filter((event) => event.item?.id === imageId);
    assert.equal(
      imageEvents.length,
      1,
      "only the ready preview is emitted, despite duplicate results",
    );
    assert.match(imageEvents.at(-1).item.text, /!\[Image\]\(file:\/\//);
    assert.equal(JSON.stringify(events).includes(imageData), false);
    assert.equal(launches[0].options.env.FIXTURE_ENV, "preserved");
    await connection.send({
      type: "session.configure",
      requestId: "live-model",
      sessionId: "fixture",
      changes: { model: "model-b" },
    });
    assert.equal(
      writes.find(
        (message) => message.type === "control_request" && message.request.subtype === "set_model",
      ).request.model,
      "model-b",
    );
    assert.equal(
      events.filter((event) => event.type === "session.config").at(-1).config.model,
      "model-b",
    );
    assert.equal(
      launches.length,
      1,
      "a model-only native control switch does not restart the active process",
    );
    sendFrame({
      type: "control_request",
      request_id: "question-permission",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            { question: "Which platform?", header: "Target", options: [{ label: "Flutter" }] },
          ],
        },
      },
    });
    await tick();
    assert.equal(
      events.find(
        (event) =>
          event.type === "session.permission" && event.request.id === "question-permission",
      ).request.kind,
      "question",
    );
    await connection.send({
      type: "session.permission",
      sessionId: "fixture",
      permissionId: "question-permission",
      response: { behavior: "allow", updatedInput: { answers: { Target: "Flutter" } } },
    });
    const answered = writes.find(
      (message) =>
        message.type === "control_response" &&
        message.response.request_id === "question-permission",
    );
    assert.deepEqual(answered.response.response.updatedInput.answers, {
      "Which platform?": "Flutter",
    });
    sendFrame({
      type: "control_request",
      request_id: "plan-permission",
      request: {
        subtype: "can_use_tool",
        tool_name: "ExitPlanMode",
        input: { plan: "Implement tests" },
      },
    });
    await tick();
    assert.equal(
      events.find(
        (event) => event.type === "session.permission" && event.request.id === "plan-permission",
      ).request.kind,
      "plan",
    );
    await connection.send({
      type: "session.permission",
      sessionId: "fixture",
      permissionId: "plan-permission",
      response: { behavior: "allow" },
    });
    assert.equal(
      writes.find(
        (message) =>
          message.type === "control_response" && message.response.request_id === "plan-permission",
      ).response.response.behavior,
      "allow",
    );
    await prompt(
      "steer",
      { type: "message", content: [{ type: "text", text: "Synthetic followup" }] },
      "steer",
    );
    assert.equal(writes.filter((message) => message.type === "user").length, 2);
    assert.equal(writes.filter((message) => message.type === "user")[1].priority, "now");
    assert.equal(launches.length, 1);
    assert.equal(
      events.find(
        (event) => event.type === "session.prompt_result" && event.clientMessageId === "steer",
      ).result.type,
      "steer",
    );
    sendFrame({
      type: "control_request",
      request_id: "stale-permission",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "fixture-only" } },
    });
    await tick();
    await connection.send({
      type: "session.prompt",
      sessionId: "fixture",
      prompt: {
        clientMessageId: "steer-clear",
        delivery: "steer",
        clearPendingPermissions: true,
        input: { type: "message", content: [{ type: "text", text: "New instruction" }] },
      },
    });
    assert.equal(
      writes.find(
        (message) =>
          message.type === "control_response" && message.response.request_id === "stale-permission",
      ).response.response.behavior,
      "deny",
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "session.permission_resolved" && event.permissionId === "stale-permission",
      ),
    );
    sendFrame({ type: "result", parent_tool_use_id: "native-child", is_error: false });
    await tick();
    assert.equal(
      events.some((event) => event.type === "session.turn" && event.state === "completed"),
      false,
      "child result never finishes parent",
    );
    assert.equal(await safeToStop("during-turn"), false);
    sendFrame({
      type: "system",
      subtype: "task_started",
      task_id: "background",
      description: "Work",
    });
    sendFrame({ type: "result", is_error: false });
    await tick();
    assert.equal(await safeToStop("background"), false);
    sendFrame({
      type: "system",
      subtype: "task_notification",
      task_id: "background",
      status: "completed",
      summary: "Done",
    });
    await tick();
    assert.equal(await safeToStop("idle"), true);
    await prompt("command", { type: "command", name: "compact", arguments: "Keep key facts" });
    assert.equal(
      writes.filter((message) => message.type === "user").at(-1).message.content[0].text,
      "/compact Keep key facts",
    );
    assert.equal(launches.length, 1);
    sendFrame({ type: "result", is_error: false });
    await tick();
    await prompt("invalid-command", { type: "command", name: "not-reported", arguments: "" });
    assert.equal(
      events.find(
        (event) =>
          event.type === "session.prompt_result" && event.clientMessageId === "invalid-command",
      ).result.type,
      "failed",
    );
  } finally {
    await connection.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("provider keeps active turn open across preempted result when steering", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage-bridge-steer-"));
  process.env.PASEO_CAGE_BRIDGE_HOME = root;
  const events = [];
  const writes = [];
  let child;
  const sendFrame = (frame) => child.stdout.write(JSON.stringify(frame) + "\n");
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const connection = createConnection(
    { versions: [1], capabilities: ["prompt.steer"] },
    {
      readConfig: async () => ({ accountId: "", cageExecutable: "" }),
      resolveExecutable: async () => "fixture-cage",
      loadCatalog: async () => ({
        models: [{ id: "model-a", label: "A" }],
        defaultModel: "model-a",
        modes: [{ id: "manual", label: "Manual" }],
        commands: [],
      }),
      spawnProcess() {
        child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        child.stdin = new Writable({
          write(chunk, _encoding, done) {
            const message = JSON.parse(chunk);
            writes.push(message);
            if (message.type === "control_request" && message.request.subtype === "initialize")
              queueMicrotask(() =>
                sendFrame({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: message.request_id,
                    response: { commands: [] },
                  },
                }),
              );
            done();
          },
        });
        return child;
      },
      terminateProcess: async (proc) => {
        proc.stdin.end();
        proc.stdout.end();
        proc.stderr.end();
        proc.emit("close", 0);
      },
    },
  );
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "steer-session",
      history: "skip",
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "steer-session",
      prompt: {
        clientMessageId: "prompt-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Initial task" }] },
      },
    });
    sendFrame({
      type: "system",
      subtype: "init",
      session_id: "native-1",
      permissionMode: "manual",
      capabilities: ["interrupt_cancel_queued_v1"],
    });
    sendFrame({ type: "command_lifecycle", command_uuid: "prompt-1", state: "started" });
    sendFrame({
      type: "assistant",
      message: { id: "msg-1", content: [{ type: "text", text: "Working on initial task" }] },
    });
    await tick();

    await connection.send({
      type: "session.prompt",
      sessionId: "steer-session",
      prompt: {
        clientMessageId: "steer-1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Switch focus" }] },
      },
    });
    assert.equal(writes.filter((m) => m.type === "user").at(-1).priority, "now");
    sendFrame({ type: "command_lifecycle", command_uuid: "steer-1", state: "queued" });
    sendFrame({
      type: "result",
      subtype: "success",
      is_error: false,
      terminal_reason: "aborted_streaming",
    });
    await tick();
    assert.equal(
      events.some((event) => event.type === "session.turn" && event.state !== "started"),
      false,
      "superseded turn result keeps the Paseo turn open for the steer",
    );

    sendFrame({ type: "command_lifecycle", command_uuid: "steer-1", state: "started" });
    sendFrame({
      type: "assistant",
      message: { id: "msg-2", content: [{ type: "text", text: "Switched focus" }] },
    });
    sendFrame({ type: "result", subtype: "success", is_error: false });
    await tick();
    const endedTurns = events.filter(
      (event) => event.type === "session.turn" && event.state !== "started",
    );
    assert.equal(endedTurns.length, 1);
    assert.equal(endedTurns[0].state, "completed");
    assert.ok(
      events.some(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "assistant_message" &&
          event.item.text.includes("Switched focus"),
      ),
    );
  } finally {
    await connection.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("provider cancels queued steers on interrupt and terminates child when unconfirmed", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage-bridge-interrupt-"));
  process.env.PASEO_CAGE_BRIDGE_HOME = root;
  const events = [];
  const writes = [];
  const launches = [];
  let child;
  let terminateCount = 0;
  let advertiseCancelQueued = true;
  const sendFrame = (frame) => child.stdout.write(JSON.stringify(frame) + "\n");
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const connection = createConnection(
    { versions: [1], capabilities: ["prompt.steer"] },
    {
      readConfig: async () => ({ accountId: "", cageExecutable: "" }),
      resolveExecutable: async () => "fixture-cage",
      loadCatalog: async () => ({
        models: [{ id: "model-a", label: "A" }],
        defaultModel: "model-a",
        modes: [{ id: "manual", label: "Manual" }],
        commands: [],
      }),
      spawnProcess(_cmd, args) {
        launches.push(args);
        child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        });
        child.stdin = new Writable({
          write(chunk, _encoding, done) {
            const message = JSON.parse(chunk);
            writes.push(message);
            if (message.type === "control_request" && message.request.subtype === "initialize") {
              queueMicrotask(() =>
                sendFrame({
                  type: "control_response",
                  response: {
                    subtype: "success",
                    request_id: message.request_id,
                    response: { commands: [] },
                  },
                }),
              );
            } else if (
              message.type === "control_request" &&
              message.request.subtype === "interrupt"
            ) {
              queueMicrotask(() => {
                if (advertiseCancelQueued) {
                  sendFrame({
                    type: "control_response",
                    response: {
                      subtype: "success",
                      request_id: message.request_id,
                      response: { still_queued: [], cancelled: ["steer-warm"] },
                    },
                  });
                }
                sendFrame({ type: "result", is_error: false });
              });
            }
            done();
          },
        });
        return child;
      },
      terminateProcess: async (proc) => {
        terminateCount++;
        proc.stdin.end();
        proc.stdout.end();
        proc.stderr.end();
        proc.emit("close", 0);
      },
    },
  );
  connection.onEvent((event) => {
    ProviderEventSchema.parse(event);
    events.push(event);
  });
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "interrupt-session",
      history: "skip",
      config: { cwd: root, env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "interrupt-session",
      prompt: {
        clientMessageId: "prompt-warm",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "First" }] },
      },
    });
    sendFrame({
      type: "system",
      subtype: "init",
      session_id: "native-int",
      permissionMode: "manual",
      capabilities: ["interrupt_cancel_queued_v1"],
    });
    sendFrame({ type: "command_lifecycle", command_uuid: "prompt-warm", state: "started" });
    await connection.send({
      type: "session.prompt",
      sessionId: "interrupt-session",
      prompt: {
        clientMessageId: "steer-warm",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Steer while warm" }] },
      },
    });
    await connection.send({
      type: "session.interrupt",
      sessionId: "interrupt-session",
      requestId: "int-warm",
    });
    assert.ok(
      writes.some(
        (m) =>
          m.type === "control_request" &&
          m.request.subtype === "cancel_async_message" &&
          m.request.message_uuid === "steer-warm",
      ),
    );
    assert.equal(
      writes.find((m) => m.type === "control_request" && m.request.subtype === "interrupt").request
        .cancel_queued,
      true,
    );
    assert.equal(terminateCount, 0, "confirmed cancel_queued keeps the warm child alive");
    assert.equal(
      events.filter((e) => e.type === "session.turn" && e.state === "canceled").length,
      1,
    );

    advertiseCancelQueued = false;
    await connection.send({
      type: "session.prompt",
      sessionId: "interrupt-session",
      prompt: {
        clientMessageId: "prompt-stale",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Second" }] },
      },
    });
    sendFrame({
      type: "system",
      subtype: "init",
      session_id: "native-int",
      permissionMode: "manual",
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "interrupt-session",
      prompt: {
        clientMessageId: "steer-stale",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Unwithdrawable steer" }] },
      },
    });
    await connection.send({
      type: "session.interrupt",
      sessionId: "interrupt-session",
      requestId: "int-stale",
    });
    assert.equal(terminateCount, 1, "unconfirmed queued steer terminates legacy child safely");
    await connection.send({
      type: "session.prompt",
      sessionId: "interrupt-session",
      prompt: {
        clientMessageId: "prompt-resumed",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Fresh turn" }] },
      },
    });
    assert.equal(launches.length, 2);
    assert.ok(launches[1].includes("--resume"));
    sendFrame({ type: "result", is_error: false });
    await tick();
  } finally {
    await connection.close();
    await rm(root, { recursive: true, force: true });
  }
});
