export function number(row: Record<string, unknown> | null | undefined, key: string): number | null {
  if (!row || typeof row !== 'object') return null;
  const value = row[key];
  if (typeof value === 'boolean' || value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function nonnegativeSum(values: Array<number | null>): number | null {
  if (values.some((v) => v === null || v < 0)) return null;
  return values.reduce<number>((acc, v) => acc + (v ?? 0), 0);
}
