/**
 * Global auth store (§1.3, §7): the token pair and everything that changes it.
 *
 * The pair is persisted in `expo-secure-store` and mirrored in memory. The
 * in-memory copy is the one used: if a rotated pair could not be written to
 * storage, re-reading would present a spent refresh token, which the server
 * treats as theft and answers by revoking the account's session (§1.3.4).
 *
 * Only the server can end a session. Being offline, timing out, being rate
 * limited or hitting a 5xx leaves the user signed in with `connectionIssue` set
 * while the refresh is retried.
 */
import { create } from 'zustand';

import { logout as logoutRequest, refresh as refreshRequest } from '@/src/api/auth';
import { ApiError, networkError } from '@/src/api/errors';
import { isAccessTokenUsable, readIdentity } from '@/src/api/jwt';
import { createRetryLoop } from '@/src/api/retry';
import { clearTokenPair, getTokenPair, setTokenPair } from '@/src/api/secureStore';
import { identifyUser, resetUser } from '@/src/purchases/purchases';

/** `offline`: the server was not reached. `unavailable`: it answered 429 or 5xx. */
export type ConnectionIssue = 'offline' | 'unavailable';

export type RefreshOutcome =
  | { status: 'refreshed'; accessToken: string }
  /** The server rejected the credentials, or there were none. */
  | { status: 'signedOut' }
  /** Undecided: still signed in, and a retry is scheduled. */
  | { status: 'unavailable'; error: ApiError };

type AuthState = {
  /** Boot-time hydration is still in flight — render the splash, not routes. */
  isLoading: boolean;
  isAuthenticated: boolean;
  /** May be expired while `connectionIssue` is set. */
  accessToken: string | null;
  /** Set while an expired token is waiting to be refreshed. Drives the banner. */
  connectionIssue: ConnectionIssue | null;

  /** Persists a fresh token pair and unlocks the `(app)` stack. */
  login: (token: string, refreshToken: string) => Promise<void>;
  /** User-initiated sign-out: always succeeds locally, and tells the server. */
  logout: () => Promise<void>;
  /** Rehydrates from secure storage on app start. Runs exactly once. */
  initializeAuth: () => Promise<void>;
  /** Rotates the token pair. Every caller shares one in-flight rotation. */
  refreshSession: () => Promise<RefreshOutcome>;
  /** Retries a pending refresh now, e.g. when the app returns to the foreground. */
  retryPendingRefresh: () => void;
};

/** How long a cold start waits on a refresh before showing the app anyway. */
const BOOT_REFRESH_WAIT_MS = 4_000;

/**
 * Guards against a second hydration pass — the root layout can remount (fast
 * refresh, theme change) and re-running would flash the splash screen.
 */
let hydration: Promise<void> | null = null;

let refreshToken: string | null = null;

/** The single in-flight rotation, shared by REST, the hub and the retry loop. */
let inFlightRefresh: Promise<RefreshOutcome> | null = null;

/** No refresh may be sent before this time (`Retry-After`). */
let retryNotBefore = 0;
let lastRefreshError: ApiError | null = null;

/**
 * Identifies one signed-in period. A refresh that finishes after the user signed
 * out must neither sign them back in nor sign out whoever came next.
 */
let epoch = 0;

export const getAuthEpoch = (): number => epoch;

/** Storage writes run in order, so a sign-out cannot be undone by a slower save. */
let storageQueue: Promise<unknown> = Promise.resolve();

function enqueueStorage(operation: () => Promise<boolean>): Promise<boolean> {
  const result = storageQueue.then(operation);
  storageQueue = result;
  return result;
}

async function persistTokens(accessToken: string, nextRefreshToken: string): Promise<void> {
  const persisted = await enqueueStorage(() => setTokenPair(accessToken, nextRefreshToken));
  if (!persisted) {
    // The session still works for this launch; it just will not survive a cold
    // start. Surfacing it beats silently logging the user out later.
    console.warn('[auth] token pair could not be persisted to secure storage');
  }
}

/**
 * True when repeating the refresh can never succeed. The 400 is the server
 * refusing the pair outright, e.g. an access token signed with a retired key:
 * without treating it as final the user would be stuck "reconnecting" forever.
 */
function isRefreshRejected(error: ApiError): boolean {
  return error.status === 401 || (error.status === 400 && error.code === 'VALIDATION_FAILED');
}

/**
 * Links the billing SDK to this account and pulls the server's entitlement view
 * (§6.1). Never awaited by the caller and never allowed to throw: neither the
 * RevenueCat SDK nor the entitlements endpoint may hold up, or fail, a sign-in.
 *
 * `entitlementStore` is imported lazily on purpose. It reaches the API client,
 * which reads *this* store for its bearer token; a static import would close
 * that cycle at module-evaluation time, when `useAuthStore` is still undefined.
 */
async function syncEntitlements(accessToken: string): Promise<void> {
  try {
    const { userId } = readIdentity(accessToken);
    if (userId) {
      await identifyUser(userId);
    }

    const { useEntitlementStore } = await import('@/src/stores/entitlementStore');
    await useEntitlementStore.getState().fetchEntitlements();
  } catch (error) {
    console.warn('[auth] entitlement sync failed:', error);
  }
}

export const useAuthStore = create<AuthState>((set, get) => {
  const refreshRetry = createRetryLoop(() => void get().refreshSession());

  /** Ends the current epoch; nothing still in flight can touch what follows. */
  const beginEpoch = () => {
    epoch += 1;
    inFlightRefresh = null;
    retryNotBefore = 0;
    lastRefreshError = null;
    refreshRetry.reset();
  };

  const clearSession = async () => {
    beginEpoch();
    refreshToken = null;
    // Memory first, so no in-flight render can read a token on its way out.
    set({ accessToken: null, isAuthenticated: false, isLoading: false, connectionIssue: null });
    await enqueueStorage(clearTokenPair);

    // Return the billing SDK to an anonymous user so the next account that
    // signs in on this device does not inherit the previous one's identity.
    await resetUser();
  };

  const reportUnavailable = (error: ApiError): RefreshOutcome => {
    set({ connectionIssue: error.status === 0 ? 'offline' : 'unavailable' });
    refreshRetry.schedule(Math.max(0, retryNotBefore - Date.now()));
    return { status: 'unavailable', error };
  };

  const performRefresh = async (startedIn: number): Promise<RefreshOutcome> => {
    const { accessToken } = get();
    if (!accessToken) {
      return { status: 'signedOut' }; // nobody is signed in
    }
    if (!refreshToken) {
      await clearSession();
      return { status: 'signedOut' };
    }

    try {
      const rotated = await refreshRequest(refreshToken, accessToken);
      if (startedIn !== epoch) {
        return { status: 'signedOut' };
      }

      refreshToken = rotated.refreshToken;
      retryNotBefore = 0;
      lastRefreshError = null;
      refreshRetry.reset();
      set({
        accessToken: rotated.accessToken,
        isAuthenticated: true,
        isLoading: false,
        connectionIssue: null,
      });
      await persistTokens(rotated.accessToken, rotated.refreshToken);
      if (startedIn !== epoch) {
        return { status: 'signedOut' };
      }
      void syncEntitlements(rotated.accessToken);
      return { status: 'refreshed', accessToken: rotated.accessToken };
    } catch (cause) {
      if (startedIn !== epoch) {
        return { status: 'signedOut' };
      }

      const error = cause instanceof ApiError ? cause : networkError();
      if (isRefreshRejected(error)) {
        console.warn('[auth] refresh token rejected; signing out:', error.code);
        await clearSession();
        return { status: 'signedOut' };
      }

      lastRefreshError = error;
      retryNotBefore = error.retryAfterMs ? Date.now() + error.retryAfterMs : 0;
      return reportUnavailable(error);
    }
  };

  return {
    isLoading: true,
    isAuthenticated: false,
    accessToken: null,
    connectionIssue: null,

    login: async (token, nextRefreshToken) => {
      beginEpoch();
      refreshToken = nextRefreshToken;
      const startedIn = epoch;

      await persistTokens(token, nextRefreshToken);
      if (startedIn !== epoch) {
        return;
      }
      set({ accessToken: token, isAuthenticated: true, isLoading: false, connectionIssue: null });

      // Fire-and-forget: the route guard should swap stacks immediately rather
      // than waiting on a store round trip.
      void syncEntitlements(token);
    },

    logout: async () => {
      const { accessToken } = get();
      const refreshUnderway = inFlightRefresh;
      const cleared = clearSession();
      if (accessToken) {
        void logoutRequest(accessToken, refreshUnderway);
      }
      await cleared;
    },

    initializeAuth: () => {
      hydration ??= (async () => {
        const stored = await getTokenPair();

        // Without the access token there is nothing to refresh with: the server
        // reads the user from it (§3.3).
        if (!stored.accessToken) {
          set({ isLoading: false });
          return;
        }

        refreshToken = stored.refreshToken;
        set({ accessToken: stored.accessToken });

        if (isAccessTokenUsable(stored.accessToken)) {
          set({ isAuthenticated: true, isLoading: false });

          // A returning user never passes through `login`, so without this the
          // entitlement store would sit at its `free` default all session and
          // show the upgrade pill to a paying subscriber.
          void syncEntitlements(stored.accessToken);
          return;
        }

        // Give the refresh a moment so a revoked session goes straight to the
        // login screen, but never hold the splash for a full network timeout.
        const startedIn = epoch;
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        const waited = new Promise<'waiting'>((resolve) => {
          waitTimer = setTimeout(() => resolve('waiting'), BOOT_REFRESH_WAIT_MS);
        });
        const result = await Promise.race([get().refreshSession(), waited]);
        clearTimeout(waitTimer);

        if (startedIn !== epoch) {
          return; // rejected, and already signed out
        }
        set({ isAuthenticated: true, isLoading: false });
        if (result === 'waiting' && get().connectionIssue === null && inFlightRefresh) {
          set({ connectionIssue: 'offline' });
        }
      })();

      return hydration;
    },

    refreshSession: () => {
      if (inFlightRefresh) {
        return inFlightRefresh;
      }
      if (lastRefreshError && Date.now() < retryNotBefore) {
        return Promise.resolve(reportUnavailable(lastRefreshError));
      }

      refreshRetry.cancel();
      const attempt = performRefresh(epoch).finally(() => {
        if (inFlightRefresh === attempt) {
          inFlightRefresh = null;
        }
      });
      inFlightRefresh = attempt;
      return attempt;
    },

    retryPendingRefresh: () => {
      if (get().connectionIssue !== null) {
        refreshRetry.reset();
        void get().refreshSession();
      }
    },
  };
});
