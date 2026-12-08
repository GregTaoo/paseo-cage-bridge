import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { orchestrationInstructions } from "../dist/server/skills.js";

test("orchestration injection follows selection and exports only Paseo-managed skills", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage-skills-"));
  try {
    for (const name of ["orchestration", "advisor", "private-unrelated"]) {
      await mkdir(join(root, name));
      await writeFile(
        join(root, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Trigger for ${name}\n---\nInstructions for ${name}\n${"Large skill body. ".repeat(4000)}`,
      );
      if (name !== "private-unrelated")
        await writeFile(
          join(root, name, ".paseo-managed-files.json"),
          JSON.stringify({ version: 1, files: { "SKILL.md": "fixture" } }),
        );
    }
    const all = await orchestrationInstructions({ mode: "all" }, [root]);
    assert.ok(all.includes("Trigger for orchestration"));
    assert.ok(all.includes("Trigger for advisor"));
    assert.ok(all.includes(JSON.stringify(join(root, "advisor", "SKILL.md"))));
    assert.ok(all.length < 8000, "large skill bodies do not overflow Windows process arguments");
    assert.equal(all.includes("Large skill body"), false);
    assert.ok(all.includes("paseo_run_command"));
    assert.ok(all.includes("paseo_cli"));
    assert.equal(all.includes("private-unrelated"), false);
    const custom = await orchestrationInstructions({ mode: "custom", skills: ["advisor"] }, [root]);
    assert.ok(custom.includes("Trigger for advisor"));
    assert.equal(custom.includes("Trigger for orchestration"), false);
    assert.equal(await orchestrationInstructions({ mode: "custom", skills: [] }, [root]), "");
    await assert.rejects(
      orchestrationInstructions({ mode: "custom", skills: ["missing"] }, [root]),
      /not installed/,
    );
    await assert.rejects(
      orchestrationInstructions({ mode: "custom", skills: ["../private-unrelated"] }, [root]),
      /not installed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
