/**
 * One retry loop with exponential backoff: about 2 s, 4 s, 8 s... up to a minute.
 *
 * The first minute stays well inside the server's limit of 10 auth requests per
 * minute per IP, and the jitter keeps a fleet of phones from returning in step
 * after an outage.
 */
import { AppState } from 'react-native';

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;

function backoffDelay(attempt: number): number {
  const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** Math.min(attempt, 10));
  return Math.round(ceiling * (0.8 + Math.random() * 0.2));
}

export type RetryLoop = {
  /** Runs once after the next delay. Does nothing if a run is already due. */
  schedule: (minDelayMs?: number) => void;
  /** Drops the due run but keeps the backoff, for when an attempt starts early. */
  cancel: () => void;
  /** Drops the due run and starts over from the shortest delay. */
  reset: () => void;
};

export function createRetryLoop(run: () => void): RetryLoop {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  const schedule = (minDelayMs = 0) => {
    if (timer) {
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      // The OS can kill a backgrounded app mid-request, and losing the answer to
      // a token refresh signs the user out. Wait for the foreground instead.
      if (AppState.currentState === 'background') {
        schedule();
        return;
      }
      run();
    }, Math.max(backoffDelay(attempt), minDelayMs));
    attempt += 1;
  };

  const cancel = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const reset = () => {
    cancel();
    attempt = 0;
  };

  return { schedule, cancel, reset };
}
