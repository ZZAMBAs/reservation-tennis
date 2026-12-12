// The reference must be independently authenticated and maintained by the caller.
// This process has no built-in reference source and therefore starts fail-closed.
export function trustedTime(wall: number, reference?: () => number): number | null {
  if (!reference || !Number.isSafeInteger(wall) || wall < 0) return null;
  try {
    const value = reference();
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - 300_000 ||
        Math.abs(wall - value) > 1000) return null;
    return value;
  } catch { return null; }
}
