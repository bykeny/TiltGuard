/**
 * Server-aligned time.
 *
 * Lock deadlines and token expiry are server timestamps, but the countdown runs
 * on the phone. A phone clock a few minutes slow would keep the confirm button
 * disabled until the watchdog had already released the lock as not complied, so
 * the offset is learned from the `Date` header every response carries.
 */

/** Below this the difference is header rounding and latency, not a wrong clock. */
const NEGLIGIBLE_OFFSET_MS = 3_000;
/** A slow response says more about the network than about the clock. */
const MAX_ROUND_TRIP_MS = 5_000;

let offsetMs = 0;

/** `Date.now()`, corrected to the server's clock when the two clearly differ. */
export function serverNow(): number {
  return Date.now() + offsetMs;
}

export function observeServerDate(dateHeader: string | null, requestStartedAt: number): void {
  const receivedAt = Date.now();
  const serverTime = dateHeader ? Date.parse(dateHeader) : NaN;
  if (!Number.isFinite(serverTime) || receivedAt - requestStartedAt > MAX_ROUND_TRIP_MS) {
    return;
  }

  const offset = serverTime - receivedAt;
  offsetMs = Math.abs(offset) < NEGLIGIBLE_OFFSET_MS ? 0 : offset;
}

/**
 * Epoch milliseconds, or `NaN`. .NET sends up to seven fractional digits;
 * ECMAScript only guarantees parsing three.
 */
export function parseUtc(timestamp: string): number {
  return Date.parse(timestamp.replace(/(\.\d{3})\d+/, '$1'));
}

/** `mm:ss`, or `h:mm:ss` from an hour on. A dash for anything not a duration. */
export function formatElapsed(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return '—';
  }

  const totalSeconds = Math.floor(elapsedMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => value.toString().padStart(2, '0');

  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}
