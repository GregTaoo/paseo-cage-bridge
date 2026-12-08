import { test } from "node:test";
import assert from "node:assert/strict";
import { ContextUsage, mcpConnectionSummary } from "../dist/server/context-usage.js";
import { TimelineStream, CompactionStream, toolItem, toolResult } from "../dist/server/timeline.js";
import { ProviderEventSchema } from "@getpaseo/plugin/server/provider";
import { formatContextTokens, formatTokenCount } from "../dist/shared/context-tokens.js";

test("compact updates one native timeline row across repeated status frames and completion", () => {
  const compact = new CompactionStream();
  const start = compact.receive({ type: "system", subtype: "status", status: "compacting" });
  assert.equal(start.type, "compaction");
  assert.equal(start.status, "loading");
  assert.equal(
    compact.receive({ type: "system", subtype: "status", status: "compacting" }),
    undefined,
  );
  const boundary = {
    type: "system",
    subtype: "compact_boundary",
    uuid: "boundary-one",
    compact_metadata: { trigger: "auto", pre_tokens: 180000, post_tokens: 32000 },
  };
  const done = compact.receive(boundary);
  assert.equal(done.id, start.id);
  assert.equal(done.status, "completed");
  assert.equal(done.trigger, "auto");
  assert.equal(done.preTokens, 180000);
  assert.equal(compact.receive(boundary), undefined);
  const manual = compact.receive({
    type: "system",
    subtype: "compact_boundary",
    uuid: "boundary-two",
    compact_metadata: { trigger: "manual", pre_tokens: 40000 },
  });
  assert.equal(manual.status, "completed");
  assert.notEqual(manual.id, done.id);
  assert.equal(manual.trigger, "manual");
  assert.equal(compact.receive({ ...boundary, parent_tool_use_id: "child" }), undefined);
  for (const item of [start, done, manual])
    ProviderEventSchema.parse({ type: "timeline.item", sessionId: "fixture", item });
  const context = new ContextUsage();
  context.receive(boundary);
  assert.equal(context.usage().contextWindowUsedTokens, 32000);
});

test("context fraction uses K/M units and distinguishes unavailable counts from zero", () => {
  assert.equal(formatContextTokens(172723, 300000), "172.7K / 300K tokens");
  assert.equal(formatContextTokens(32000, 1000000), "32K / 1M tokens");
  assert.equal(formatContextTokens(0, 200000), "0 / 200K tokens");
  assert.equal(formatContextTokens(undefined, 200000), "— / 200K tokens");
  assert.equal(formatContextTokens(3500), "3.5K / — tokens");
  assert.equal(formatContextTokens(), undefined);
  assert.equal(formatTokenCount(999950), "1M");
  const context = new ContextUsage();
  context.restore({ contextWindowUsedTokens: 172723, contextWindowMaxTokens: 300000 });
  assert.deepEqual(context.metrics([{ label: "Messages", value: "170K tokens" }]), [
    { label: "Context", value: "172.7K / 300K tokens" },
    { label: "Messages", value: "170K tokens" },
  ]);
});

test("context counts current request including caches, never cumulative turn totals or another model", () => {
  const context = new ContextUsage();
  assert.deepEqual(context.usage(), {});
  context.beginTurn();
  context.receive({
    type: "stream_event",
    event: {
      type: "message_start",
      message: {
        model: "active",
        usage: { input_tokens: 100, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 },
      },
    },
  });
  context.receive({
    type: "stream_event",
    event: { type: "message_delta", usage: { input_tokens: 120, output_tokens: 12 } },
  });
  assert.equal(context.usage().contextWindowUsedTokens, 362);
  context.receive({
    type: "result",
    usage: { input_tokens: 999999 },
    modelUsage: { old: { contextWindow: 1000000 }, active: { contextWindow: 200000 } },
  });
  assert.deepEqual(context.usage(), {
    contextWindowUsedTokens: 362,
    contextWindowMaxTokens: 200000,
  });
  context.beginTurn();
  context.receive({
    type: "assistant",
    message: {
      model: "active",
      usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 25 },
    },
  });
  assert.equal(context.usage().contextWindowUsedTokens, 3025);
  context.receive({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { pre_tokens: 190000 },
  });
  assert.equal(context.usage().contextWindowUsedTokens, undefined);
  context.native({ totalTokens: 4000, rawMaxTokens: 200000, maxTokens: 160000 });
  assert.deepEqual(context.usage(), {
    contextWindowUsedTokens: 4000,
    contextWindowMaxTokens: 200000,
  });
  assert.throws(() => context.native({ totalTokens: NaN, maxTokens: 0 }));
});

test("tool cards preserve full commands and output and stream native thinking with stable IDs", () => {
  const block = {
    id: "bash-id",
    name: "Bash",
    input: { command: "flutter test\ndart analyze", description: "Run Flutter checks" },
  };
  const call = toolItem(block, "/project");
  assert.equal(call.name, "Bash: Run Flutter checks");
  assert.deepEqual(call.detail, {
    type: "shell",
    command: "flutter test\ndart analyze",
    cwd: "/project",
  });
  const result = toolResult(call, {
    content: [{ type: "text", text: "Tests passed" }],
    is_error: false,
  });
  assert.equal(result.detail.command, block.input.command);
  assert.equal(result.detail.output, "Tests passed");
  ProviderEventSchema.parse({ type: "timeline.item", sessionId: "fixture", item: result });
  const stream = new TimelineStream();
  const event = (data) => stream.receive({ type: "stream_event", event: data }, "/project");
  event({ type: "message_start", message: { id: "native-message" } });
  const initial = event({
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "" },
  });
  assert.equal(initial, undefined, "empty thinking is not a synthetic placeholder");
  const thinking = event({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Native reasoning" },
  });
  assert.equal(thinking.id, "native-message:thinking");
  assert.equal(thinking.text, "Native reasoning");
  assert.equal(thinking.type, "reasoning");
  event({
    type: "content_block_start",
    index: 1,
    content_block: { type: "tool_use", id: "bash-id", name: "Bash", input: {} },
  });
  assert.equal(
    event({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: '{"command":' },
    }),
    undefined,
  );
  const tool = event({
    type: "content_block_delta",
    index: 1,
    delta: { type: "input_json_delta", partial_json: '"flutter test"}' },
  });
  assert.equal(tool.id, "bash-id");
  assert.equal(tool.detail.command, "flutter test");
});

test("per-block SDK snapshots reconcile thinking and text without duplicate rows or stale placeholders", () => {
  const stream = new TimelineStream(),
    rows = new Map();
  const receive = (event) => {
    const row = stream.receive({ type: "stream_event", event }, "/project");
    if (row) rows.set(row.id, row);
    return row;
  };
  const snapshot = (uuid, content) => {
    for (const row of stream.snapshot(
      { type: "assistant", uuid, message: { id: "api-message", content } },
      "/project",
    ))
      rows.set(row.id, row);
  };
  receive({ type: "message_start", message: { id: "api-message" } });
  assert.equal(
    receive({
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    }),
    undefined,
  );
  receive({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Actual thought" },
  });
  // SDK emits a snapshot of just this block before content_block_stop.
  snapshot("thinking-snapshot", [{ type: "thinking", thinking: "Actual thought, completed." }]);
  receive({ type: "content_block_stop", index: 0 });
  receive({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
  receive({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "One reply" },
  });
  // Snapshot's array offset is 0, but the actual streamed block index is 1.
  snapshot("text-snapshot", [{ type: "text", text: "One reply." }]);
  assert.deepEqual(
    stream.snapshot(
      {
        type: "assistant",
        uuid: "text-snapshot",
        message: { id: "api-message", content: [{ type: "text", text: "One reply." }] },
      },
      "/project",
    ),
    [],
  );
  receive({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "." } });
  receive({ type: "content_block_stop", index: 1 });
  receive({ type: "message_stop" });
  assert.deepEqual(
    [...rows.values()].map((row) => [row.type, row.text]),
    [
      ["reasoning", "Actual thought, completed."],
      ["assistant_message", "One reply."],
    ],
  );
  for (const row of rows.values())
    ProviderEventSchema.parse({ type: "timeline.item", sessionId: "fixture", item: row });
  // Repeating the same snapshot with a different envelope UUID still updates its row.
  snapshot("replayed-text-snapshot", [{ type: "text", text: "One reply." }]);
  assert.equal(rows.size, 2);
});

test("snapshot-only thinking works and multiple blocks retain their content order", () => {
  const stream = new TimelineStream();
  const snapshot = (uuid, content) =>
    stream.snapshot(
      { type: "assistant", uuid, message: { id: "snapshot-only", content } },
      "/project",
    );
  assert.equal(
    snapshot("thought", [{ type: "thinking", thinking: "Native completed thinking" }])[0].text,
    "Native completed thinking",
  );
  assert.equal(
    snapshot("text-first", [{ type: "text", text: "First paragraph" }])[0].text,
    "First paragraph",
  );
  assert.equal(
    snapshot("text-second", [{ type: "text", text: "Second paragraph" }])[0].text,
    "First paragraph\n\nSecond paragraph",
  );
  const empty = new TimelineStream();
  assert.deepEqual(
    empty.snapshot(
      {
        type: "assistant",
        message: {
          id: "empty",
          content: [
            { type: "thinking", thinking: "" },
            { type: "redacted_thinking", data: "opaque" },
          ],
        },
      },
      "/project",
    ),
    [],
  );
});

test("MCP diagnostics expose authentication failure while excluding headers and bearer credentials", () => {
  const summary = mcpConnectionSummary({
    mcpServers: [
      {
        name: "computer",
        status: "needs-auth",
        config: { headers: { Authorization: "Bearer very-secret" } },
        error: "HTTP 401 Bearer another-secret",
      },
    ],
  });
  assert.equal(summary[0].status, "needs-auth");
  assert.equal(JSON.stringify(summary).includes("very-secret"), false);
  assert.equal(JSON.stringify(summary).includes("another-secret"), false);
  assert.ok(summary[0].error.includes("401"));
});
