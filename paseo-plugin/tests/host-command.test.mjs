import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostCommandManager,
  JobOutputBuffer,
  normalizeHostPath,
} from "../dist/server/host-command.js";
import { handleMcp } from "../dist/server/mcp.js";

const emptyConfig = async () => ({
  cageExecutable: "",
  paseoExecutable: "",
  projectDirectory: "",
  accountId: "",
});

test("host command runner executes in arbitrary directories without Cage project checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-host-cmd-"));
  const manager = new HostCommandManager(emptyConfig);
  t.after(async () => {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  });

  await t.test(
    "runs foreground command in explicit directory and preserves UTF-8 output",
    async () => {
      const command =
        process.platform === "win32"
          ? "Write-Output ((Get-Location).Path + '::中文测试')"
          : 'printf "%s::中文测试\\n" "$(pwd)"';
      const result = await manager.run({ command, dir });
      assert.equal(result.exit_code, 0);
      assert.ok(result.output.includes(dir));
      assert.ok(result.output.includes("中文测试"));
    },
  );

  await t.test(
    "falls back to configured projectDirectory or homedir when dir is omitted",
    async () => {
      const configuredManager = new HostCommandManager(async () => ({
        ...(await emptyConfig()),
        projectDirectory: dir,
      }));
      t.after(() => configuredManager.close());
      const command = process.platform === "win32" ? "(Get-Location).Path" : "pwd";
      const fromConfig = await configuredManager.run({ command });
      assert.equal(fromConfig.exit_code, 0);
      assert.ok(fromConfig.output.includes(dir));

      const fromHome = await manager.run({ command });
      assert.equal(fromHome.exit_code, 0);
      assert.ok(fromHome.output.trim().length > 0);
    },
  );

  await t.test("returns non-zero exit_code cleanly instead of throwing", async () => {
    const result = await manager.run({
      command: process.platform === "win32" ? "Write-Output 'boom'; exit 7" : "echo boom; exit 7",
      dir,
    });
    assert.equal(result.exit_code, 7);
    assert.ok(result.output.includes("boom"));
  });

  await t.test(
    "supports commandFile and rejects invalid paths or conflicting arguments",
    async () => {
      const scriptPath = join(dir, "cmd.txt");
      await writeFile(
        scriptPath,
        process.platform === "win32" ? "Write-Output 'from-file'" : "echo from-file",
        "utf8",
      );
      const result = await manager.run({ commandFile: scriptPath, dir });
      assert.equal(result.exit_code, 0);
      assert.ok(result.output.includes("from-file"));

      await assert.rejects(
        manager.run({ command: "echo hi", commandFile: scriptPath, dir }),
        /not both/,
      );
      await assert.rejects(manager.run({ command: "echo hi", dir: "relative/dir" }), /absolute/);
      await assert.rejects(
        manager.run({ command: "echo hi", dir: join(dir, "missing") }),
        /does not exist/,
      );
    },
  );

  if (process.platform === "win32") {
    await t.test(
      "supports cmd shell on Windows and normalizes Git-Bash style drive paths",
      async () => {
        assert.equal(normalizeHostPath("/c/Users/test", "win32"), "c:/Users/test");
        const result = await manager.run({
          command: "echo cmd-one && echo cmd-two",
          shell: "cmd",
          dir,
        });
        assert.equal(result.exit_code, 0);
        assert.ok(result.output.includes("cmd-one"));
        assert.ok(result.output.includes("cmd-two"));
      },
    );
  }
});

test("host command background jobs support incremental offset reads, wait_seconds, and stop", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-host-job-"));
  const manager = new HostCommandManager(emptyConfig);
  t.after(async () => {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  });

  const nodePath = JSON.stringify(process.execPath);
  const start = await manager.run({
    command:
      process.platform === "win32"
        ? `& ${nodePath} -e "console.log('step1'); setTimeout(() => { console.log('step2'); }, 150);"`
        : `${nodePath} -e "console.log('step1'); setTimeout(() => { console.log('step2'); }, 150);"`,
    dir,
    background: true,
  });
  assert.ok(start.job);
  assert.equal(start.running, true);

  const done = await manager.job({ job: start.job, wait_seconds: 10, offset: 0 });
  assert.equal(done.running, undefined);
  assert.equal(done.exit_code, 0);
  assert.ok(done.output.includes("step1"));
  assert.ok(done.output.includes("step2"));
  assert.ok(typeof done.next_offset === "number" && done.next_offset > 0);

  const tail = await manager.job({ job: start.job, offset: done.next_offset });
  assert.equal(tail.output, "");
  assert.equal(tail.next_offset, done.next_offset);

  const longStart = await manager.run({
    command:
      process.platform === "win32"
        ? `& ${nodePath} -e "setTimeout(() => {}, 3000)"`
        : `${nodePath} -e "setTimeout(() => {}, 3000)"`,
    dir,
    background: true,
  });
  const stopped = await manager.job({ job: longStart.job, stop: true });
  assert.equal(stopped.running, undefined);

  const timed = await manager.run({
    command:
      process.platform === "win32"
        ? `& ${nodePath} -e "setTimeout(() => {}, 3000)"`
        : `${nodePath} -e "setTimeout(() => {}, 3000)"`,
    dir,
    timeout_seconds: 1,
  });
  assert.equal(timed.timed_out, true);
});

test("JobOutputBuffer slices UTF-8 cleanly and tracks offsets", () => {
  const buffer = new JobOutputBuffer();
  buffer.append(Buffer.from("hello-中文-", "utf8"));
  const first = buffer.readFrom(0);
  assert.equal(first.output, "hello-中文-");
  buffer.append(Buffer.from("tail", "utf8"));
  const second = buffer.readFrom(first.nextOffset);
  assert.equal(second.output, "tail");
  assert.equal(second.skippedBytes, 0);
});

test("handleMcp executes paseo_run_command and paseo_command_job via JSON-RPC", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-mcp-cmd-"));
  const previousHome = process.env.PASEO_CAGE_BRIDGE_HOME;
  process.env.PASEO_CAGE_BRIDGE_HOME = join(dir, "state");
  try {
    const reply = await handleMcp({
      id: 42,
      method: "tools/call",
      params: {
        name: "paseo_run_command",
        arguments: {
          command: process.platform === "win32" ? "Write-Output 'mcp-ok'" : "echo mcp-ok",
          dir,
        },
      },
    });
    assert.equal(reply.result.isError, undefined);
    const parsed = JSON.parse(reply.result.content[0].text);
    assert.equal(parsed.exit_code, 0);
    assert.ok(parsed.output.includes("mcp-ok"));

    const missingJob = await handleMcp({
      id: 43,
      method: "tools/call",
      params: { name: "paseo_command_job", arguments: { job: "missing-job-id" } },
    });
    assert.equal(missingJob.result.isError, true);
  } finally {
    if (previousHome === undefined) delete process.env.PASEO_CAGE_BRIDGE_HOME;
    else process.env.PASEO_CAGE_BRIDGE_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  }
});
