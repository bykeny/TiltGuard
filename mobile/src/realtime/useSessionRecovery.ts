/**
 * Keeps the app in step with the server while someone is signed in.
 *
 * Mounted once, in the root layout. It owns every long-lived subscription the
 * recovery logic needs — the `AppState` listener, the hub connection and the
 * lock poll — so each has exactly one place where it starts and stops.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { parseUtc, serverNow } from '@/src/api/clock';
import { useAuthStore } from '@/src/stores/authStore';
import { useEntitlementStore } from '@/src/stores/entitlementStore';
import { useSessionStore } from '@/src/stores/sessionStore';
import { tiltHub } from './tiltHub';

/** 30 requests a minute at most, well under the server's 120 per user. */
const LOCK_POLL_MS = 4_000;

export function useSessionRecovery(): void {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const isOnline = useAuthStore((state) => state.connectionIssue === null);
  const activeSessionId = useSessionStore((state) => state.activeSessionId);
  const lockExpiresAtUtc = useSessionStore((state) => state.cooldownLock?.lockExpiresAtUtc);

  // Covers both the explicit sign-out and the one a rejected refresh token
  // forces (§1.3.4), so the next user never inherits a live session.
  useEffect(() => {
    if (!isAuthenticated) {
      useSessionStore.getState().reset();
      useEntitlementStore.getState().reset();
    }
  }, [isAuthenticated]);

  // On sign-in, on a cold start, and again once a pending token refresh succeeds.
  useEffect(() => {
    if (isAuthenticated && isOnline) {
      void useSessionStore.getState().syncActiveSession();
    }
  }, [isAuthenticated, isOnline]);

  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }

    // iOS also reports `active` after `inactive` (a notification shade, a call
    // banner), when nothing was suspended and there is nothing to recover.
    let wasInBackground = AppState.currentState === 'background';
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background') {
        wasInBackground = true;
      } else if (next === 'active' && wasInBackground) {
        wasInBackground = false;
        useAuthStore.getState().retryPendingRefresh();
        void useSessionStore.getState().syncActiveSession();
        tiltHub.resume();
      }
    });
    return () => subscription.remove();
  }, [isAuthenticated]);

  // The hub is up exactly while there is a session to listen to.
  useEffect(() => {
    if (!isAuthenticated || !activeSessionId) {
      return;
    }
    tiltHub.connect(activeSessionId);
    return () => tiltHub.disconnect();
  }, [isAuthenticated, activeSessionId]);

  // A token refresh that just succeeded means the network is back, so do not
  // leave the hub waiting out its delay.
  useEffect(() => {
    if (isOnline) {
      tiltHub.resume();
    }
  }, [isOnline]);

  // Past the end of the countdown a release is due at any moment, by the
  // watchdog at the latest. Ask for it, in case its push gets lost.
  useEffect(() => {
    if (!lockExpiresAtUtc) {
      return;
    }

    let interval: ReturnType<typeof setInterval> | undefined;
    const poll = () => {
      if (AppState.currentState !== 'background') {
        void useSessionStore.getState().syncActiveSession({ poll: true });
      }
    };
    const timeout = setTimeout(
      () => {
        poll();
        interval = setInterval(poll, LOCK_POLL_MS);
      },
      Math.max(0, parseUtc(lockExpiresAtUtc) - serverNow())
    );
    return () => {
      clearTimeout(timeout);
      clearInterval(interval);
    };
  }, [lockExpiresAtUtc]);
}
