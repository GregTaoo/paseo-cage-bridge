import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { splitToolImages, renderToolImage } from "../dist/server/images.js";
import { toolItem, toolResult } from "../dist/server/timeline.js";

const data =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK1sAAAAASUVORK5CYII=";
const image = { type: "image", source: { type: "base64", media_type: "image/png", data } };

test("tool images preserve text and placeholders without base64 in cards or errors", () => {
  for (const name of ["Read", "mcp__computer__screenshot"]) {
    const call = toolItem({ id: "read", name, input: { file_path: "/vm/image.png" } }, "/host");
    for (const is_error of [false, true]) {
      const result = toolResult(call, {
        content: [{ type: "text", text: "Screenshot" }, image],
        is_error,
      });
      assert.ok(JSON.stringify(result).includes("Screenshot"));
      assert.ok(JSON.stringify(result).includes("[image]"));
      assert.equal(JSON.stringify(result).includes(data), false);
    }
  }
  const split = splitToolImages([image, { type: "image", mimeType: "image/png", data }]);
  assert.equal(split.images.length, 2);
  assert.deepEqual(
    split.content.map((part) => part.text),
    ["[image]", "[image]"],
  );
  assert.deepEqual(splitToolImages("plain text"), { content: "plain text", images: [] });
});

test("received image bytes become stable native markdown attachments, with encoded paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "cage images (fixture)-"));
  try {
    const input = splitToolImages([image]).images[0];
    const results = await Promise.all([renderToolImage(input, root), renderToolImage(input, root)]);
    assert.equal(results[0], results[1]);
    assert.match(results[0], /^\n\n!\[Image\]\(file:\/\//);
    const url = results[0].trim().slice("![Image](".length, -1);
    assert.deepEqual(await readFile(fileURLToPath(url)), Buffer.from(data, "base64"));
    assert.equal((await readdir(root)).length, 1);
    for (const bad of [
      { data, mimeType: "image/svg+xml" },
      { data: "invalid!", mimeType: "image/png" },
      { data: "", mimeType: "image/png" },
      { data: "A".repeat(45 * 1024 * 1024), mimeType: "image/png" },
      splitToolImages([{ type: "image", source: { type: "url", url: "file:///secret" } }])
        .images[0],
    ])
      await assert.rejects(renderToolImage(bad, root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
