export interface CageAccount {
  id: string;
  name?: string;
  label?: string;
  email?: string;
  organization?: string;
  status?: string;
  plan?: string;
  enabled?: boolean;
  usage_status?: string;
  usage_checked_at?: number;
  quota?: { observed_at?: number; five_hour?: CageWindow; seven_day?: CageWindow };
}
interface CageWindow {
  used_percentage: number;
  resets_at?: number;
  observed_at?: number;
}
export const isoSeconds = (value?: number) =>
  value && Number.isFinite(value) ? new Date(value * 1000).toISOString() : undefined;

export function quotaReport(account: CageAccount) {
  const windows = (
    [
      ["five_hour", "5 hours", "5h", 18000],
      ["seven_day", "Weekly", "wk", 604800],
    ] as const
  ).flatMap(([id, label, shortLabel, durationSeconds]) => {
    const value = account.quota?.[id];
    if (!value || !Number.isFinite(value.used_percentage)) return [];
    const usedPct = Math.min(100, Math.max(0, value.used_percentage));
    return [
      {
        id,
        label,
        shortLabel,
        durationSeconds,
        summary: true,
        usedPct,
        remainingPct: 100 - usedPct,
        resetsAt: isoSeconds(value.resets_at) ?? null,
      },
    ];
  });
  if (!windows.length)
    return {
      status: "unavailable" as const,
      problem: {
        kind: "no_quota" as const,
        detail: `Cage has no quota snapshot (${account.usage_status ?? account.status ?? "unknown"}).`,
      },
    };
  return {
    status: "available" as const,
    planLabel: account.plan,
    observedAt: isoSeconds(account.quota?.observed_at ?? account.usage_checked_at),
    windows,
    details: [{ id: "source", label: "Source", value: "Cage account snapshot" }],
  };
}
