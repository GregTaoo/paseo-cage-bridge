import { test } from "node:test";
import assert from "node:assert/strict";
import { createUsageRefresher } from "../dist/server/usage-refresh.js";

test("Paseo usage fetch triggers Cage refresh before reading quota and coalesces only concurrent calls", async () => {
  const order = [];
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const refresh = createUsageRefresher({
    readConfig: async () => ({}),
    cageCall: async (_, operation, input) => {
      order.push(["refresh", operation, input]);
      await ready;
    },
    cageAccounts: async () => {
      order.push(["read"]);
      return [
        {
          id: "account",
          usage_status: "reported",
          quota: { observed_at: 1700000000, five_hour: { used_percentage: 25 } },
        },
      ];
    },
  });
  const one = refresh("account"),
    two = refresh("account");
  assert.equal(one, two);
  await Promise.resolve();
  assert.equal(order.length, 1);
  assert.equal(order[0][1], "claude-accounts.change");
  assert.deepEqual(order[0][2], { action: "refresh", id: "account" });
  release();
  assert.equal((await one).windows[0].remainingPct, 75);
  await refresh("account");
  assert.deepEqual(
    order.map((value) => value[0]),
    ["refresh", "read", "refresh", "read"],
  );
});

test("quota refresh failures never return a stale successful snapshot", async () => {
  let reads = 0;
  const runtime = {
    readConfig: async () => ({}),
    cageCall: async () => {},
    cageAccounts: async () => {
      reads++;
      return [
        { id: "account", usage_status: "error", quota: { five_hour: { used_percentage: 25 } } },
      ];
    },
  };
  await assert.rejects(createUsageRefresher(runtime)("account"), /refresh failed/);
  const failed = createUsageRefresher({
    ...runtime,
    cageCall: async () => {
      throw new Error("Cage network failed");
    },
  });
  await assert.rejects(failed("account"), /network failed/);
  assert.equal(reads, 1);
  await assert.rejects(
    failed("account"),
    /network failed/,
    "failure does not poison future attempts",
  );
  const missing = createUsageRefresher({ ...runtime, cageAccounts: async () => [] });
  assert.equal((await missing("account")).status, "unavailable");
});
