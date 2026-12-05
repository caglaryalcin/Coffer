const MINUTE_MS = 60_000;

export function remainingAutoLockMs(
  lastActivityAtMs: number,
  nowMs: number,
  autoLockMinutes: number,
): number | null {
  if (!Number.isFinite(autoLockMinutes) || autoLockMinutes <= 0) return null;

  const durationMs = autoLockMinutes * MINUTE_MS;
  const elapsedMs = Math.max(0, nowMs - lastActivityAtMs);
  return Math.max(0, durationMs - elapsedMs);
}
