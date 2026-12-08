import { readConfig } from "./config.js";
import { cageCall, cageAccounts } from "./cage-cli.js";
import { quotaReport } from "./quota.js";

const defaults = { readConfig, cageCall, cageAccounts };
/** Share only concurrent requests; every later fetch asks Cage to refresh again. */
export function createUsageRefresher(overrides: Partial<typeof defaults> = {}) {
  const runtime = { ...defaults, ...overrides };
  const pending = new Map<string, Promise<Awaited<ReturnType<typeof quotaReport>>>>();
  return function refresh(accountId: string) {
    const active = pending.get(accountId);
    if (active) return active;
    const task = (async () => {
      const config = await runtime.readConfig();
      await runtime.cageCall(config, "claude-accounts.change", {
        action: "refresh",
        id: accountId,
      });
      const account = (await runtime.cageAccounts(config)).find((item) => item.id === accountId);
      if (!account)
        return {
          status: "unavailable" as const,
          problem: {
            kind: "no_quota" as const,
            detail: "This account is no longer reported by Cage.",
          },
        };
      if (account.usage_status === "error" || account.usage_status === "identity_changed")
        throw new Error(
          `Cage quota refresh failed (${account.usage_status}); old quota was not returned`,
        );
      if (account.usage_status === "unavailable" || account.usage_status === "not_applicable")
        return {
          status: "unavailable" as const,
          problem: {
            kind: "no_quota" as const,
            detail: `Cage quota refresh returned ${account.usage_status}.`,
          },
        };
      return quotaReport(account);
    })();
    pending.set(accountId, task);
    void task
      .finally(() => {
        if (pending.get(accountId) === task) pending.delete(accountId);
      })
      .catch(() => {});
    return task;
  };
}
export const refreshCageUsage = createUsageRefresher();
