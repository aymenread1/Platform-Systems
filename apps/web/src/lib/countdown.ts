/** Wait used when a 429 has no usable Retry-After, and the pause before a code may be resent. */
export const DEFAULT_WAIT_S = 60;
const MAX_WAIT_S = 86_400;

/**
 * Seconds to wait from a Retry-After header (delta-seconds or an HTTP-date), clamped to
 * [1, 86400]. Missing or malformed → DEFAULT_WAIT_S. O(1).
 */
export function parseRetryAfter(header: string | null, nowMs: number): number {
  const value = header?.trim() ?? '';
  let seconds: number;
  if (/^[0-9]{1,12}$/.test(value)) {
    seconds = Number(value);
  } else {
    const at = /[a-z]/i.test(value) ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(at)) return DEFAULT_WAIT_S;
    seconds = Math.ceil((at - nowMs) / 1000);
  }
  return Math.min(MAX_WAIT_S, Math.max(1, seconds));
}

/** Whole seconds left until `deadlineMs`, rounded up; never negative. O(1). */
export function remainingSeconds(deadlineMs: number, nowMs: number): number {
  return Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000));
}

/** m:ss with Western digits, e.g. 75 → "1:15". O(1). */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
