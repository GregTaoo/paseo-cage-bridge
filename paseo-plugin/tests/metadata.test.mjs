import { test } from "node:test";
import assert from "node:assert/strict";
import { metadataFromFrame, permissionModesFromHelp } from "../dist/server/metadata.js";
import { tools } from "../dist/server/mcp.js";
import { catalogFromMetadata } from "../dist/server/catalog.js";

test("model discovery is owned by the Cage plugin and visible only to applications", () => {
  const tool = tools.find((value) => value.name === "bridge_models");
  assert.deepEqual(tool._meta.ui.visibility, ["app"]);
  const raw = {
    models: [{ value: "fixture", displayName: "Fixture", supportedEffortLevels: ["low", "high"] }],
    commands: [],
    account: { private: true },
  };
  const result = metadataFromFrame(
    {
      type: "control_response",
      response: { request_id: "fixture", subtype: "success", response: raw },
    },
    "fixture",
  );
  assert.deepEqual(result.models, raw.models);
  assert.equal("account" in result, false);
  assert.equal(result.userMessagesSent, 0);
  const permissionModes = permissionModesFromHelp(
    '--permission-mode <mode> Permission mode\n    (choices: "acceptEdits", "auto",\n    "bypassPermissions", "manual",\n    "dontAsk", "plan")\n  --permission-prompts <target>',
  );
  const catalog = catalogFromMetadata({ ...result, permissionModes });
  assert.equal(catalog.models[0].id, "fixture");
  assert.deepEqual(
    catalog.models[0].thinkingOptions.map((value) => value.id),
    ["low", "high"],
  );
  assert.deepEqual(
    catalog.modes.map((value) => value.id),
    ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"],
  );
  assert.equal(catalog.defaultMode, "manual");
});
test("missing metadata is not replaced with invented model aliases", () => {
  const result = metadataFromFrame(
    {
      type: "control_response",
      response: { request_id: "fixture", subtype: "success", response: {} },
    },
    "fixture",
  );
  assert.equal(result.models, null);
  assert.throws(() => catalogFromMetadata(result), /no model catalog/);
});
