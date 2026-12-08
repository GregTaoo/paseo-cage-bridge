import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { BridgeConfig } from "../shared/bridge.js";
import { readConfig } from "./config.js";

const DEFAULT_FOREGROUND_TIMEOUT_SECONDS = 120;
const MAX_FOREGROUND_TIMEOUT_SECONDS = 1800;
const DEFAULT_BACKGROUND_TIMEOUT_SECONDS = 1800;
const MAX_BACKGROUND_TIMEOUT_SECONDS = 21600;
const MAX_JOB_WAIT_SECONDS = 50;
const MAX_COMMAND_FILE_BYTES = 1024 * 1024;
const MAX_RETAINED_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_STORED_JOBS = 128;
const FINISHED_JOB_TTL_MS = 30 * 60 * 1000;

export interface HostCommandResult {
  job?: string;
  running?: boolean;
  exit_code: number;
  output: string;
  truncated?: boolean;
  timed_out?: boolean;
  next_offset?: number;
  skipped_bytes?: number;
}

export interface RunCommandInput {
  command?: unknown;
  commandFile?: unknown;
  dir?: unknown;
  shell?: unknown;
  background?: unknown;
  timeout_seconds?: unknown;
}

export interface CommandJobInput {
  job?: unknown;
  stop?: unknown;
  wait_seconds?: unknown;
  offset?: unknown;
}

export function normalizeHostPath(path: string, platform = process.platform) {
  return platform === "win32" ? path.replace(/^\/([a-zA-Z])\//u, "$1:/") : path;
}

function trimLeadingUtf8Continuations(buffer: Buffer): { slice: Buffer; trimmed: number } {
  let start = 0;
  while (start < buffer.length && start < 3 && (buffer[start] & 0xc0) === 0x80) start++;
  return { slice: buffer.subarray(start), trimmed: start };
}

function trimTrailingIncompleteUtf8(buffer: Buffer): Buffer {
  if (!buffer.length) return buffer;
  // Walk back up to 3 bytes to check whether the slice ends inside a multi-byte sequence.
  let i = buffer.length - 1;
  while (i >= 0 && buffer.length - i <= 4 && (buffer[i] & 0xc0) === 0x80) i--;
  if (i < 0 || (buffer[i] & 0x80) === 0) return buffer;
  const lead = buffer[i];
  const expectedLength =
    (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return buffer.length - i < expectedLength ? buffer.subarray(0, i) : buffer;
}

export class JobOutputBuffer {
  private buffer: Buffer = Buffer.alloc(0);
  private baseOffset = 0;
  private totalBytes = 0;

  append(chunk: Buffer) {
    if (!chunk.length) return;
    this.totalBytes += chunk.length;
    let combined: Buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (combined.length > MAX_RETAINED_BYTES) {
      const drop = combined.length - MAX_RETAINED_BYTES;
      const trimmed = trimLeadingUtf8Continuations(combined.subarray(drop));
      this.baseOffset += drop + trimmed.trimmed;
      combined = trimmed.slice;
    }
    this.buffer = combined;
  }

  snapshot(): { output: string; truncated: boolean; nextOffset: number; skippedBytes: number } {
    if (this.buffer.length <= MAX_RESPONSE_BYTES) {
      return {
        output: this.buffer.toString("utf8"),
        truncated: this.baseOffset > 0,
        nextOffset: this.totalBytes,
        skippedBytes: this.baseOffset,
      };
    }
    const rawDrop = this.buffer.length - MAX_RESPONSE_BYTES;
    const { slice, trimmed } = trimLeadingUtf8Continuations(this.buffer.subarray(rawDrop));
    return {
      output: slice.toString("utf8"),
      truncated: true,
      nextOffset: this.totalBytes,
      skippedBytes: this.baseOffset + rawDrop + trimmed,
    };
  }

  readFrom(offset: number): {
    output: string;
    truncated: boolean;
    nextOffset: number;
    skippedBytes: number;
  } {
    const requested = Math.max(0, Math.floor(offset));
    if (requested >= this.totalBytes) {
      return {
        output: "",
        truncated: false,
        nextOffset: this.totalBytes,
        skippedBytes: 0,
      };
    }
    const skippedBytes = requested < this.baseOffset ? this.baseOffset - requested : 0;
    const startIndex = Math.max(0, requested - this.baseOffset);
    const maxEnd = Math.min(this.buffer.length, startIndex + MAX_RESPONSE_BYTES);
    let slice: Buffer = this.buffer.subarray(startIndex, maxEnd);
    if (maxEnd < this.buffer.length) slice = trimTrailingIncompleteUtf8(slice);
    const nextOffset = this.baseOffset + startIndex + slice.length;
    return {
      output: slice.toString("utf8"),
      truncated: nextOffset < this.totalBytes,
      nextOffset,
      skippedBytes,
    };
  }
}

async function resolveCommandText(input: RunCommandInput, platform = process.platform) {
  if (input.command !== undefined && input.commandFile !== undefined)
    throw new Error("Provide command or commandFile, not both");
  if (input.commandFile !== undefined) {
    if (typeof input.commandFile !== "string" || !input.commandFile.trim())
      throw new Error("commandFile must be an absolute file path");
    const path = normalizeHostPath(input.commandFile.trim(), platform);
    if (!isAbsolute(path)) throw new Error("commandFile must be an absolute path");
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_COMMAND_FILE_BYTES)
      throw new Error("commandFile must be a regular file of at most 1 MiB");
    const content = await readFile(path, "utf8");
    if (!content.trim()) throw new Error("commandFile is empty");
    return content;
  }
  if (typeof input.command !== "string" || !input.command.trim())
    throw new Error("command is required");
  return input.command;
}

async function resolveRunDirectory(
  rawDir: unknown,
  loadConfig: () => Promise<BridgeConfig>,
  platform = process.platform,
) {
  if (rawDir !== undefined && rawDir !== null) {
    if (typeof rawDir !== "string") throw new Error("dir must be an absolute directory path");
    const trimmed = rawDir.trim();
    if (trimmed) {
      const normalized = normalizeHostPath(trimmed, platform);
      if (!isAbsolute(normalized)) throw new Error(`dir must be an absolute path: ${rawDir}`);
      let info;
      try {
        info = await stat(normalized);
      } catch {
        throw new Error(`Directory does not exist: ${normalized}`);
      }
      if (!info.isDirectory()) throw new Error(`Path is not a directory: ${normalized}`);
      return normalized;
    }
  }
  const config = await loadConfig();
  if (config.projectDirectory) {
    const candidate = normalizeHostPath(config.projectDirectory.trim(), platform);
    try {
      if ((await stat(candidate)).isDirectory()) return candidate;
    } catch {
      /* Fall back to homedir if configured default directory no longer exists. */
    }
  }
  return homedir();
}

async function isFile(path: string) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function findExecutableOnPath(
  names: string[],
  env = process.env,
  skipSystem32 = false,
): Promise<string | undefined> {
  const systemRoot = (env.SystemRoot || env.WINDIR || "C:\\Windows").toLowerCase();
  const dirs = (env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.replace(/^"|"$/gu, "").trim())
    .filter(Boolean);
  for (const dir of dirs) {
    if (skipSystem32 && dir.toLowerCase().startsWith(join(systemRoot, "system32").toLowerCase()))
      continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (await isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

async function resolveWindowsBash(env = process.env) {
  const candidates = [
    env.ProgramFiles && join(env.ProgramFiles, "Git", "bin", "bash.exe"),
    env.ProgramFiles && join(env.ProgramFiles, "Git", "usr", "bin", "bash.exe"),
    env["ProgramFiles(x86)"] && join(env["ProgramFiles(x86)"], "Git", "bin", "bash.exe"),
    env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ].filter(Boolean) as string[];
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  // Prefer Git Bash over the Windows System32 WSL shim if both exist on PATH.
  const onPath = await findExecutableOnPath(["bash.exe"], env, true);
  if (onPath) return onPath;
  throw new Error(
    "Git Bash (bash.exe) was not found; install Git for Windows or use powershell/cmd",
  );
}

function encodePowerShellCommand(command: string) {
  const utf8Setup =
    "$ProgressPreference = 'SilentlyContinue'; [Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n";
  return Buffer.from(utf8Setup + command, "utf16le").toString("base64");
}

async function resolveShellInvocation(
  rawShell: unknown,
  command: string,
  platform = process.platform,
  env = process.env,
): Promise<{
  executable: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}> {
  if (rawShell !== undefined && typeof rawShell !== "string")
    throw new Error("shell must be a string");
  const normalized = (rawShell ?? "").trim().toLowerCase();

  if (platform === "win32") {
    const selected = !normalized || normalized === "default" ? "powershell" : normalized;
    if (selected === "powershell") {
      return {
        executable: "powershell.exe",
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-OutputFormat",
          "Text",
          "-EncodedCommand",
          encodePowerShellCommand(command),
        ],
      };
    }
    if (selected === "pwsh") {
      const pwsh = await findExecutableOnPath(["pwsh.exe"], env);
      if (!pwsh) throw new Error("PowerShell 7 (pwsh.exe) is not installed on this computer");
      return {
        executable: pwsh,
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-OutputFormat",
          "Text",
          "-EncodedCommand",
          encodePowerShellCommand(command),
        ],
      };
    }
    if (selected === "cmd") {
      return {
        executable: env.ComSpec || "cmd.exe",
        args: ["/d", "/s", "/c", command],
        windowsVerbatimArguments: true,
      };
    }
    if (selected === "bash") {
      return {
        executable: await resolveWindowsBash(env),
        args: ["-lc", command],
      };
    }
    throw new Error(
      `Unsupported Windows shell: ${rawShell}. Choose powershell, pwsh, bash, or cmd`,
    );
  }

  const selected = !normalized || normalized === "default" ? "default" : normalized;
  if (selected === "default") {
    return { executable: env.SHELL || "/bin/sh", args: ["-c", command] };
  }
  if (selected === "bash" || selected === "sh" || selected === "zsh") {
    return { executable: selected, args: ["-c", command] };
  }
  throw new Error(`Unsupported Unix shell: ${rawShell}. Choose bash, sh, or zsh`);
}

function clampTimeoutSeconds(raw: unknown, background: boolean) {
  const defaultSeconds = background
    ? DEFAULT_BACKGROUND_TIMEOUT_SECONDS
    : DEFAULT_FOREGROUND_TIMEOUT_SECONDS;
  const maxSeconds = background ? MAX_BACKGROUND_TIMEOUT_SECONDS : MAX_FOREGROUND_TIMEOUT_SECONDS;
  if (raw === undefined || raw === null) return defaultSeconds;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
    throw new Error("timeout_seconds must be a positive number");
  return Math.min(Math.ceil(raw), maxSeconds);
}

interface ManagedJob {
  id: string;
  child: ChildProcessWithoutNullStreams;
  buffer: JobOutputBuffer;
  running: boolean;
  exitCode: number;
  timedOut: boolean;
  finishedAt?: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  done: Promise<void>;
  forceFinish?: () => void;
}

export class HostCommandManager {
  private jobs = new Map<string, ManagedJob>();
  private closed = false;

  constructor(private loadConfig: () => Promise<BridgeConfig> = readConfig) {}

  private sweep() {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (!job.running && job.finishedAt && now - job.finishedAt > FINISHED_JOB_TTL_MS) {
        this.jobs.delete(id);
      }
    }
    while (this.jobs.size >= MAX_STORED_JOBS) {
      const evict = [...this.jobs.values()].find((job) => !job.running);
      if (!evict) break;
      this.jobs.delete(evict.id);
    }
  }

  private async stopJob(job: ManagedJob) {
    if (!job.running) return;
    if (process.platform !== "win32" && job.child.pid) {
      try {
        process.kill(-job.child.pid, "SIGKILL");
      } catch {
        await terminateProcess(job.child).catch(() => {
          try {
            job.child.kill("SIGKILL");
          } catch {}
        });
      }
    } else {
      await terminateProcess(job.child).catch(() => {
        try {
          job.child.kill("SIGKILL");
        } catch {}
      });
    }
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      job.done,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, 2000);
        graceTimer.unref();
      }),
    ]).finally(() => {
      if (graceTimer) clearTimeout(graceTimer);
    });
    if (job.running) {
      job.child.stdout.destroy();
      job.child.stderr.destroy();
      job.forceFinish?.();
    }
  }

  private formatResult(
    job: ManagedJob,
    options: { includeJob?: boolean; offset?: number } = {},
  ): HostCommandResult {
    const read =
      typeof options.offset === "number" && options.offset > 0
        ? job.buffer.readFrom(options.offset)
        : job.buffer.snapshot();
    return {
      ...(options.includeJob ? { job: job.id } : {}),
      ...(job.running ? { running: true } : {}),
      exit_code: job.exitCode,
      output: read.output,
      ...(read.truncated ? { truncated: true } : {}),
      ...(job.timedOut ? { timed_out: true } : {}),
      ...(options.includeJob || typeof options.offset === "number"
        ? { next_offset: read.nextOffset }
        : {}),
      ...(read.skippedBytes > 0 ? { skipped_bytes: read.skippedBytes } : {}),
    };
  }

  async run(input: RunCommandInput): Promise<HostCommandResult> {
    if (this.closed) throw new Error("Host command manager is closed");
    const command = await resolveCommandText(input);
    const background = Boolean(input.background);
    if (input.background !== undefined && typeof input.background !== "boolean")
      throw new Error("background must be a boolean");
    const timeoutSeconds = clampTimeoutSeconds(input.timeout_seconds, background);
    const cwd = await resolveRunDirectory(input.dir, this.loadConfig);
    const invocation = await resolveShellInvocation(input.shell, command);

    this.sweep();
    const id = randomUUID();
    const buffer = new JobOutputBuffer();
    const child = spawnProcess(invocation.executable, invocation.args, {
      cwd,
      env: { ...process.env },
      stdio: "pipe",
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    child.stdin.end();
    child.stdout.on("data", (chunk: Buffer) => buffer.append(chunk));
    child.stderr.on("data", (chunk: Buffer) => buffer.append(chunk));

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const job: ManagedJob = {
      id,
      child,
      buffer,
      running: true,
      exitCode: 0,
      timedOut: false,
      done,
    };

    const finish = (exitCode: number) => {
      if (!job.running) return;
      job.running = false;
      job.exitCode = exitCode;
      job.finishedAt = Date.now();
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      resolveDone();
    };
    job.forceFinish = () => finish(1);

    child.once("error", (error) => {
      buffer.append(Buffer.from(String(error) + "\n", "utf8"));
      finish(1);
    });
    child.once("close", (code, signal) => {
      finish(code ?? (signal ? 1 : 0));
    });

    job.timeoutTimer = setTimeout(() => {
      if (!job.running) return;
      job.timedOut = true;
      void this.stopJob(job);
    }, timeoutSeconds * 1000);
    job.timeoutTimer.unref();

    this.jobs.set(id, job);

    if (background) {
      return this.formatResult(job, { includeJob: true });
    }

    await job.done;
    const result = this.formatResult(job, { includeJob: false });
    this.jobs.delete(id);
    return result;
  }

  async job(input: CommandJobInput): Promise<HostCommandResult> {
    if (typeof input.job !== "string" || !input.job.trim()) throw new Error("job is required");
    const job = this.jobs.get(input.job.trim());
    if (!job) throw new Error(`Unknown command job: ${input.job}`);

    if (input.stop !== undefined && typeof input.stop !== "boolean")
      throw new Error("stop must be a boolean");
    if (
      input.offset !== undefined &&
      (typeof input.offset !== "number" || !Number.isFinite(input.offset) || input.offset < 0)
    )
      throw new Error("offset must be a non-negative integer");

    let waitSeconds = 0;
    if (input.wait_seconds !== undefined && input.wait_seconds !== null) {
      if (
        typeof input.wait_seconds !== "number" ||
        !Number.isFinite(input.wait_seconds) ||
        input.wait_seconds < 0
      )
        throw new Error("wait_seconds must be a non-negative number");
      waitSeconds = Math.min(input.wait_seconds, MAX_JOB_WAIT_SECONDS);
    }

    if (input.stop) {
      await this.stopJob(job);
    } else if (job.running && waitSeconds > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        job.done,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitSeconds * 1000);
          timer.unref();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }

    return this.formatResult(job, {
      includeJob: true,
      ...(typeof input.offset === "number" ? { offset: input.offset } : {}),
    });
  }

  async close() {
    this.closed = true;
    const running = [...this.jobs.values()].filter((job) => job.running);
    await Promise.allSettled(running.map((job) => this.stopJob(job)));
    for (const job of this.jobs.values()) {
      if (job.timeoutTimer) clearTimeout(job.timeoutTimer);
    }
    this.jobs.clear();
  }
}
