/**
 * SignalR connection for the active session (§4, §7).
 *
 * `connect(sessionId)` states an intent, not a single attempt: from then until
 * `disconnect()` the hub keeps itself connected. SignalR retries a dropped
 * connection a few times and then gives up for good, and never retries a failed
 * first attempt; the retry loop here takes over in both cases.
 *
 * Every attempt gets its own `HubConnection`, with handlers registered once when
 * it is built. Only the current one is listened to, so a connection that is
 * still closing cannot deliver a second copy of an event or change the status.
 *
 * This module never navigates: it updates the session store, and the screens
 * react to that.
 */
import {
  HubConnectionBuilder,
  HubConnectionState,
  LogLevel,
  type HubConnection,
} from '@microsoft/signalr';
import { AppState } from 'react-native';
import { create } from 'zustand';

import { getFreshAccessToken } from '@/src/api/client';
import { API_TIMEOUT_MS, TILT_HUB_URL } from '@/src/api/config';
import { isAccessTokenUsable } from '@/src/api/jwt';
import { createRetryLoop } from '@/src/api/retry';
import { useAuthStore } from '@/src/stores/authStore';
import { useSessionStore } from '@/src/stores/sessionStore';
import {
  readCooldownLockPayload,
  readCooldownRelease,
  readSessionState,
  readTiltAlert,
} from './payloads';

export type HubStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

/** Small store so screens can render a live connection pip. */
export const useHubStatus = create<{ status: HubStatus }>(() => ({ status: 'disconnected' }));

const setStatus = (status: HubStatus) => useHubStatus.setState({ status });

/** §4.4 reconnect policy, verbatim. */
const RECONNECT_DELAYS_MS = [0, 2000, 5000, 10000, 30000];

/** `invoke` has no timeout of its own, and a dead socket can take 30 s to notice. */
const CONFIRM_TIMEOUT_MS = 10_000;

/** The session to stay connected for; `null` means the hub should be down. */
let wantedSessionId: string | null = null;
let connection: HubConnection | null = null;
let connecting: Promise<void> | null = null;
/** The token last handed to a negotiate, and one the server refused with a 401. */
let sentToken: string | null = null;
let rejectedToken: string | null = null;

const restart = createRetryLoop(() => void open());

const sync = () => void useSessionStore.getState().syncActiveSession();

function registerHandlers(hub: HubConnection) {
  /** Ignores superseded connections, and re-reads state if a payload is unusable. */
  const on = <T>(event: string, read: (source: unknown) => T | null, apply: (payload: T) => void) =>
    hub.on(event, (source: unknown) => {
      if (hub !== connection) {
        return;
      }
      const payload = read(source);
      if (payload) {
        apply(payload);
      } else {
        console.warn(`[tiltHub] unexpected ${event} payload:`, source);
        sync();
      }
    });

  const session = useSessionStore.getState();
  on('ReceiveTiltAlert', readTiltAlert, session.setTiltAlert);
  on('CooldownLockEngaged', readCooldownLockPayload, session.engageCooldown);
  on('CooldownLockReleased', readCooldownRelease, session.releaseCooldown);
  on('ReceiveSessionState', readSessionState, session.applySessionState);

  hub.onreconnecting(() => {
    if (hub === connection) {
      setStatus('reconnecting');
    }
  });

  hub.onreconnected(() => {
    if (hub === connection) {
      void onConnected(hub);
    }
  });

  hub.onclose(() => {
    if (hub === connection) {
      connection = null;
      setStatus('disconnected');
      restart.schedule();
    }
  });
}

/** Runs after every (re)connect: group membership is tied to the connection id (§4.4). */
async function onConnected(hub: HubConnection): Promise<void> {
  setStatus('connected');
  restart.reset();

  try {
    await hub.invoke('JoinSession', wantedSessionId);
  } catch (error) {
    console.warn('[tiltHub] JoinSession failed:', error);
  }

  // Join first, then read: whatever happens from the join on is pushed, and
  // whatever was missed before it is in the snapshot.
  if (hub === connection) {
    sync();
  }
}

function buildConnection(): HubConnection {
  const hub = new HubConnectionBuilder()
    .withUrl(TILT_HUB_URL, {
      // Called before every negotiate, so a token that expired while the socket
      // was up is refreshed first, through the same single refresh REST uses.
      accessTokenFactory: async () => {
        // SignalR's own reconnects also run in the background, where the app can
        // be killed before a rotated token is saved. `resume` tries again.
        if (
          AppState.currentState === 'background' &&
          !isAccessTokenUsable(useAuthStore.getState().accessToken)
        ) {
          throw new Error('Token refresh deferred until the app is in the foreground.');
        }
        sentToken = await getFreshAccessToken(rejectedToken);
        return sentToken;
      },
      timeout: API_TIMEOUT_MS,
    })
    .withAutomaticReconnect(RECONNECT_DELAYS_MS)
    .configureLogging(__DEV__ ? LogLevel.Warning : LogLevel.Error)
    .build();

  registerHandlers(hub);
  return hub;
}

/** Forgets the current connection, whatever state it is in, and closes it. */
function abandonConnection(): void {
  const old = connection;
  connection = null;
  connecting = null;
  old?.stop().catch((error: unknown) => console.warn('[tiltHub] stop failed:', error));
}

/** Resolves once connected or failed; never rejects. A failure is retried later. */
function open(): Promise<void> {
  if (!wantedSessionId || connection?.state === HubConnectionState.Connected) {
    return Promise.resolve();
  }
  if (connecting) {
    return connecting;
  }

  restart.cancel();
  // Possibly sitting out a 30 s reconnect delay; a fresh start is quicker.
  abandonConnection();

  const hub = buildConnection();
  connection = hub;
  setStatus('connecting');

  const attempt = (async () => {
    try {
      await hub.start();
    } catch (error) {
      if (hub === connection) {
        // Realtime is an enhancement: REST carries the same evaluations (§3.6)
        // and syncs recover the lock, so this must not break the session.
        console.warn('[tiltHub] connection failed:', error);
        if (/\b401\b/.test(String(error))) {
          rejectedToken = sentToken; // do not offer it again, whatever its `exp` says
        }
        connection = null;
        connecting = null;
        setStatus('disconnected');
        restart.schedule();
      }
      return;
    }
    if (hub === connection) {
      connecting = null;
      rejectedToken = null;
      void onConnected(hub);
    }
  })();
  connecting = attempt;
  return attempt;
}

export function connect(sessionId: string): void {
  if (wantedSessionId !== sessionId) {
    disconnect();
    wantedSessionId = sessionId;
  }
  void open();
}

export function disconnect(): void {
  wantedSessionId = null;
  rejectedToken = null;
  restart.reset();
  abandonConnection();
  setStatus('disconnected');
}

/** Reconnects now instead of waiting out a delay, e.g. on return to the foreground. */
export function resume(): void {
  if (wantedSessionId && connection?.state !== HubConnectionState.Connected) {
    restart.reset();
    void open();
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMED_OUT')), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export type ConfirmOutcome =
  /** The lock is over, whether by this call, an earlier one or the watchdog. */
  | 'released'
  /** Before 80%, by the server's clock. */
  | 'notReady'
  /** The server does not know this cooldown. */
  | 'notFound'
  /** Not reached, or no answer. Safe to repeat. */
  | 'failed';

/** Tells the server the user completed the cooldown (§4.3). Never rejects. */
export async function confirmCooldownCompliance(cooldownId: string): Promise<ConfirmOutcome> {
  let hub: HubConnection | null = null;
  try {
    await withTimeout(open(), CONFIRM_TIMEOUT_MS);
    hub = connection;
    if (hub?.state !== HubConnectionState.Connected) {
      return 'failed';
    }

    const result: unknown = await withTimeout(
      hub.invoke('ConfirmCooldownCompliance', cooldownId),
      CONFIRM_TIMEOUT_MS
    );
    useSessionStore
      .getState()
      .releaseCooldown(readCooldownRelease(result) ?? { cooldownId, complianceVerified: false });
    return 'released';
  } catch (error) {
    // SignalR wraps the server's code: "An unexpected error occurred invoking
    // '...' on the server. HubException: COOLDOWN_NOT_READY".
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[tiltHub] ConfirmCooldownCompliance failed:', message);

    // Whatever went wrong, find out where the lock stands: a confirmation whose
    // reply was lost has still released it.
    sync();

    if (message.includes('COOLDOWN_NOT_READY')) {
      return 'notReady';
    }
    if (message.includes('COOLDOWN_NOT_FOUND')) {
      return 'notFound';
    }
    if (message === 'TIMED_OUT' && hub !== null && hub === connection) {
      // The socket is probably dead, so a retry over it would hang as well.
      abandonConnection();
      void open();
    }
    return 'failed';
  }
}

export const tiltHub = { connect, disconnect, resume, confirmCooldownCompliance };
