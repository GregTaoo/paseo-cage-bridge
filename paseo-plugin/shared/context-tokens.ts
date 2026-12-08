const valid = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export function formatTokenCount(value: number): string {
  if (!valid(value)) return "—";
  const rounded = (amount: number) => Number(amount.toFixed(1)).toString();
  if (value >= 999_950) return `${rounded(value / 1_000_000)}M`;
  if (value >= 1_000) return `${rounded(value / 1_000)}K`;
  return Math.round(value).toString();
}

export function formatContextTokens(used?: number, max?: number): string | undefined {
  const usedKnown = valid(used),
    maxKnown = valid(max) && max > 0;
  if (!usedKnown && !maxKnown) return;
  return `${usedKnown ? formatTokenCount(used) : "—"} / ${maxKnown ? formatTokenCount(max) : "—"} tokens`;
}
