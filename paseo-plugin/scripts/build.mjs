import { rm } from "node:fs/promises";
import { dirname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const target = resolve(root, "dist");
if (dirname(target) !== resolve(root) || basename(target) !== "dist")
  throw new Error("Unexpected build output path");
await rm(target, { recursive: true, force: true });
const require = createRequire(import.meta.url);
const result = spawnSync(
  process.execPath,
  [require.resolve("typescript/lib/tsc.js"), "-p", resolve(root, "tsconfig.build.json")],
  { cwd: root, stdio: "inherit", windowsHide: true },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
