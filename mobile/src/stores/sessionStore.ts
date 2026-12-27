/**
 * Session store (§7): mirrors the server's session state machine.
 *
 * Three inputs drive it, and they race:
 *   - `syncActiveSession`, which reads the server's whole answer and is
 *     authoritative,
 *   - REST responses (§3.4-3.6), and
 *   - SignalR pushes (§4.4).
 * Responses and pushes make the UI react at once; anything they leave uncertain
 * is settled by a sync.
 */
import { create } from 'zustand';

import { parseUtc, serverNow } from '@/src/api/clock';
import { ApiError, readCooldownLock } from '@/src/api/errors';
import { createRetryLoop } from '@/src/api/retry';
import {
  endSession as endSessionRequest,
  getActiveSession,
  logMatch as logMatchRequest,
  startSession as startSessionRequest,
  type ActiveCooldown,
  type ActiveSession,
  type GameType,
  type LogMatchRequest,
  type MatchLogResponse,
  type RecommendedCooldown,
  type SessionEndResponse,
  type SessionStartResponse,
} from '@/src/api/sessions';
import { randomUuid } from '@/src/api/uuid';
import type {
  CooldownLockPayload,
  CooldownReleasePayload,
  SessionStatePayload,
  TiltAlertPayload,
} from '@/src/realtime/payloads';
import { useAuthStore } from '@/src/stores/authStore';

export type SessionState = 'Idle' | 'InMatch' | 'Evaluating' | 'CooldownLocked';

export type CooldownLock = ActiveCooldown & {
  /** Pieced together locally; the next sync replaces it with the server's version. */
  isProvisional: boolean;
};

/** What the user entered for one match. */
export type MatchDraft = Omit<LogMatchRequest, 'sessionId' | 'clientMatchId'>;

/**
 * A match whose outcome on the server is not known. Retrying sends exactly this
 * again: with the same id the server returns the original result if it already
 * has the match, so changed values must not travel under it.
 */
export type PendingMatch = {
  sessionId: string;
  clientMatchId: string;
  draft: MatchDraft;
};

type SessionStoreState = {
  activeSessionId: string | null;
  gameType: GameType | null;
  sessionState: SessionState;
  latestAlert: TiltAlertPayload | null;
  cooldownLock: CooldownLock | null;
  /** ISO-8601 session start, for the duration ticker. */
  startedAt: string | null;
  matchesLogged: number;
  pendingMatch: PendingMatch | null;
  isBusy: boolean;

  /** Resolves `null` when a session was already open and has been resumed. */
  startSession: (gameType: GameType) => Promise<SessionStartResponse | null>;
  endSession: () => Promise<SessionEndResponse>;
  /** Retries `pendingMatch` if there is one; otherwise logs `draft` as a new match. */
  logMatch: (draft: MatchDraft) => Promise<MatchLogResponse>;
  discardPendingMatch: () => void;

  /**
   * Replaces local session and lock state with the server's. Concurrent calls
   * share one request. Resolves `false` if the server could not be read, in
   * which case a retry is already scheduled.
   *
   * `poll` marks a routine check: it may reuse an answer already on its way,
   * where every other caller needs one at least as new as its own call.
   */
  syncActiveSession: (options?: { poll?: boolean }) => Promise<boolean>;

  setTiltAlert: (payload: TiltAlertPayload) => void;
  engageCooldown: (payload: CooldownLockPayload) => void;
  releaseCooldown: (payload: CooldownReleasePayload) => void;
  applySessionState: (payload: SessionStatePayload) => void;
  reset: () => void;
};

const IDLE_STATE = {
  activeSessionId: null,
  gameType: null,
  sessionState: 'Idle' as SessionState,
  latestAlert: null,
  cooldownLock: null,
  startedAt: null,
  matchesLogged: 0,
  pendingMatch: null,
};

/** `TiltEngine:ReleaseGraceSeconds`. Only for a provisional lock, until the sync. */
const DEFAULT_RELEASE_GRACE_MS = 120_000;
const MAX_SYNC_READS = 3;

/** Bumped by `reset`, so work begun for one user cannot land in the next one's state. */
let generation = 0;
/** Bumped by every change, so a snapshot read before one is not applied after it. */
let revision = 0;
let inFlightSync: Promise<boolean> | null = null;
/** A release is final, so anything still describing this lock is out of date. */
let lastReleasedId: string | null = null;

const toIso = (epochMs: number): string => new Date(epochMs).toISOString();

/** The state a session rests in: a standing lock always wins. */
function restingState(state: {
  cooldownLock: CooldownLock | null;
  activeSessionId: string | null;
}): SessionState {
  if (state.cooldownLock) {
    return 'CooldownLocked';
  }
  return state.activeSessionId ? 'InMatch' : 'Idle';
}

/**
 * Builds a lock from an evaluation, which names the cooldown but not its
 * deadlines. The unlock time is set to 100%, late but never early, for the
 * moment until the push or the sync brings the real one. Returns `null` for
 * advice and for a cooldown that is already over.
 */
function lockFromEvaluation(
  action: RecommendedCooldown | null,
  evaluatedAtUtc: string
): CooldownLock | null {
  if (!action?.isMandatory || !action.cooldownId || action.cooldownId === lastReleasedId) {
    return null;
  }

  const expiresAt = parseUtc(evaluatedAtUtc) + action.durationSeconds * 1000;
  if (!(serverNow() < expiresAt + DEFAULT_RELEASE_GRACE_MS)) {
    return null;
  }

  return {
    cooldownId: action.cooldownId,
    strategyType: action.strategyType,
    durationSeconds: action.durationSeconds,
    startedAtUtc: evaluatedAtUtc,
    unlockAtUtc: toIso(expiresAt),
    lockExpiresAtUtc: toIso(expiresAt),
    autoReleaseAtUtc: toIso(expiresAt + DEFAULT_RELEASE_GRACE_MS),
    coachMessage: 'Tilt is critical. Reset before you queue again.',
    isProvisional: true,
  };
}

/** Fallback for a 423 whose follow-up sync failed. The real deadlines are in the error. */
function lockFromRefusal(error: ApiError): CooldownLock | null {
  const refused = readCooldownLock(error);
  if (!refused) {
    return null;
  }
  const now = serverNow();
  return {
    ...refused,
    strategyType: 'breathing',
    startedAtUtc: toIso(now),
    durationSeconds: Math.max(1, Math.round((parseUtc(refused.lockExpiresAtUtc) - now) / 1000)),
    coachMessage: 'Step away from the queue.',
    isProvisional: true,
  };
}

/** A repeated or late evaluation must not replace a newer one. */
function newerAlert(
  current: TiltAlertPayload | null,
  next: TiltAlertPayload
): TiltAlertPayload | null {
  // The evaluation behind a lock that is already over: the engine has started
  // afresh since, so showing it would report a tilt level that no longer holds.
  const cooldownId = next.recommendedCooldownAction?.cooldownId ?? null;
  if (cooldownId !== null && cooldownId === lastReleasedId) {
    return current;
  }
  return current && parseUtc(current.evaluatedAtUtc) > parseUtc(next.evaluatedAtUtc)
    ? current
    : next;
}

export const useSessionStore = create<SessionStoreState>((set, get) => {
  const syncRetry = createRetryLoop(() => void get().syncActiveSession());

  const settle = () => set((state) => ({ sessionState: restingState(state) }));

  /** Drops the current lock. The engine starts afresh after one, so the read goes too. */
  const clearLock = (cooldownId: string) => {
    lastReleasedId = cooldownId;
    set((state) => ({
      cooldownLock: null,
      latestAlert: null,
      sessionState: restingState({ ...state, cooldownLock: null }),
    }));
  };

  const applySnapshot = (snapshot: ActiveSession | null) => {
    if (!snapshot) {
      set({ ...IDLE_STATE });
      return;
    }

    const held = get().cooldownLock;
    const active =
      snapshot.activeCooldown?.cooldownId === lastReleasedId ? null : snapshot.activeCooldown;
    if (held && !active) {
      clearLock(held.cooldownId);
    }

    set((state) => {
      const isSameSession = state.activeSessionId === snapshot.sessionId;
      // A lock never changes once the server has described it; keeping the
      // object spares the lock screen a re-render on every poll.
      const isKnownLock =
        held !== null && !held.isProvisional && held.cooldownId === active?.cooldownId;
      const cooldownLock = isKnownLock ? held : active && { ...active, isProvisional: false };

      const next = {
        activeSessionId: snapshot.sessionId,
        gameType: snapshot.gameType,
        startedAt: snapshot.startTime,
        matchesLogged: snapshot.matchesCount,
        latestAlert: isSameSession ? state.latestAlert : null,
        pendingMatch: isSameSession ? state.pendingMatch : null,
        cooldownLock,
      };
      const isEvaluating = state.sessionState === 'Evaluating' && !cooldownLock;
      return { ...next, sessionState: isEvaluating ? 'Evaluating' : restingState(next) };
    });
  };

  const runSync = async (startedIn: number): Promise<boolean> => {
    let isApplied = false;
    try {
      for (let read = 0; read < MAX_SYNC_READS && !isApplied; read += 1) {
        const readFrom = revision;
        const snapshot = await getActiveSession();
        if (startedIn !== generation) {
          return false;
        }
        // Something changed while this was on its way, so it may describe the
        // moment before. Read again rather than undo the change.
        if (readFrom === revision) {
          applySnapshot(snapshot);
          isApplied = true;
        }
      }
    } catch (error) {
      console.warn('[session] sync failed:', error);
    }

    if (startedIn !== generation) {
      return false;
    }
    inFlightSync = null;
    if (isApplied) {
      syncRetry.reset();
    } else if (useAuthStore.getState().connectionIssue === null) {
      // Otherwise the pending token refresh is already retrying, and its
      // success triggers a sync.
      syncRetry.schedule();
    }
    return isApplied;
  };

  /** A 423: show the server's lock, or what the error says of it if we cannot read it. */
  const adoptRefusedLock = async (error: ApiError, startedIn: number) => {
    const isSynced = await get().syncActiveSession();
    if (!isSynced && startedIn === generation && !get().cooldownLock) {
      set({ cooldownLock: lockFromRefusal(error) });
    }
  };

  return {
    ...IDLE_STATE,
    isBusy: false,

    startSession: async (gameType) => {
      const startedIn = generation;
      set({ isBusy: true });
      try {
        const session = await startSessionRequest(gameType);
        if (startedIn === generation) {
          revision += 1;
          set({
            ...IDLE_STATE,
            activeSessionId: session.sessionId,
            gameType: session.gameType,
            startedAt: session.startTime,
            sessionState: 'InMatch',
          });
        }
        return session;
      } catch (error) {
        // §3.4: a session is already open, here or on another device. Load the
        // real one, with its own game and start time, instead of dead-ending.
        if (error instanceof ApiError && error.status === 409) {
          await get().syncActiveSession();
          if (get().activeSessionId) {
            return null;
          }
        } else if (startedIn === generation) {
          // The session may have been opened and only the answer lost.
          void get().syncActiveSession();
        }
        throw error;
      } finally {
        if (startedIn === generation) {
          set({ isBusy: false });
        }
      }
    },

    endSession: async () => {
      const { activeSessionId } = get();
      if (!activeSessionId) {
        throw new ApiError('NOT_FOUND', 'No active session to end.', 404);
      }

      const startedIn = generation;
      set({ isBusy: true });
      try {
        const summary = await endSessionRequest(activeSessionId);
        if (startedIn === generation) {
          revision += 1;
          set({ ...IDLE_STATE });
        }
        return summary;
      } catch (error) {
        if (startedIn === generation) {
          if (error instanceof ApiError && error.isCooldownLock) {
            // §3.5: ending is not an escape hatch from a mandatory cooldown.
            await adoptRefusedLock(error, startedIn);
            settle();
          } else {
            // A 404 means it is already over; a lost answer may mean the same.
            await get().syncActiveSession();
          }
        }
        throw error;
      } finally {
        if (startedIn === generation) {
          set({ isBusy: false });
        }
      }
    },

    logMatch: async (draft) => {
      const { activeSessionId, pendingMatch } = get();
      if (!activeSessionId) {
        throw new ApiError('NOT_FOUND', 'No active session.', 404);
      }

      const isRetry = pendingMatch?.sessionId === activeSessionId;
      const match: PendingMatch = isRetry
        ? pendingMatch
        : { sessionId: activeSessionId, clientMatchId: randomUuid(), draft };

      const startedIn = generation;
      set((state) => ({
        isBusy: true,
        pendingMatch: match,
        sessionState: state.cooldownLock ? 'CooldownLocked' : 'Evaluating',
      }));

      try {
        const result = await logMatchRequest({
          ...match.draft,
          sessionId: match.sessionId,
          clientMatchId: match.clientMatchId,
        });
        if (startedIn !== generation || get().activeSessionId !== match.sessionId) {
          return result;
        }

        const { recommendedCooldown, ...evaluation } = result.tiltEvaluation;
        revision += 1;
        set((state) => {
          const cooldownLock =
            state.cooldownLock ?? lockFromEvaluation(recommendedCooldown, result.loggedAt);
          return {
            cooldownLock,
            sessionState: restingState({ ...state, cooldownLock }),
            pendingMatch: null,
            // A retry may be answered with a match that is already counted.
            matchesLogged: isRetry ? state.matchesLogged : state.matchesLogged + 1,
            latestAlert: newerAlert(state.latestAlert, {
              tiltCoefficient: evaluation.tiltCoefficient,
              riskFlag: evaluation.riskFlag,
              consecutiveLosses: evaluation.consecutiveLosses,
              tiltTrajectory: evaluation.tiltTrajectory,
              recommendedCooldownAction: recommendedCooldown,
              evaluatedAtUtc: result.loggedAt,
            }),
          };
        });

        // The server's match count and, if this locked, the lock's deadlines.
        void get().syncActiveSession();
        return result;
      } catch (error) {
        if (startedIn !== generation) {
          throw error;
        }

        // Undecided: keep the match so a retry repeats the same id. Anything
        // else is the server's final answer about it.
        const isUndecided = !(error instanceof ApiError) || error.isTransient;
        if (!isUndecided) {
          set({ pendingMatch: null });
        }

        if (error instanceof ApiError && error.isCooldownLock) {
          await adoptRefusedLock(error, startedIn);
        } else {
          // The match may have been saved, and may even have locked the session.
          void get().syncActiveSession();
        }
        settle();
        throw error;
      } finally {
        if (startedIn === generation) {
          set({ isBusy: false });
        }
      }
    },

    discardPendingMatch: () => {
      if (!get().isBusy) {
        set({ pendingMatch: null });
      }
    },

    syncActiveSession: ({ poll = false } = {}) => {
      if (!useAuthStore.getState().isAuthenticated) {
        return Promise.resolve(false);
      }
      if (!poll) {
        revision += 1;
      }
      if (!inFlightSync) {
        syncRetry.cancel();
        inFlightSync = runSync(generation);
      }
      return inFlightSync;
    },

    setTiltAlert: (payload) => {
      revision += 1;
      set((state) => {
        const cooldownLock =
          state.cooldownLock ??
          lockFromEvaluation(payload.recommendedCooldownAction, payload.evaluatedAtUtc);
        return {
          latestAlert: newerAlert(state.latestAlert, payload),
          cooldownLock,
          sessionState: cooldownLock ? 'CooldownLocked' : state.sessionState,
        };
      });
    },

    engageCooldown: (payload) => {
      if (payload.cooldownId === lastReleasedId) {
        return;
      }
      revision += 1;
      set({
        sessionState: 'CooldownLocked',
        cooldownLock: { ...payload, isProvisional: false },
      });
    },

    releaseCooldown: ({ cooldownId }) => {
      const held = get().cooldownLock;
      if (held && held.cooldownId !== cooldownId) {
        return; // about another lock; this one stands
      }
      revision += 1;
      if (held) {
        clearLock(cooldownId);
      } else {
        lastReleasedId = cooldownId;
      }
    },

    applySessionState: ({ sessionId, matchesLogged }) => {
      // The lock itself comes from the sync that follows every join; this
      // payload says that there is one but not which.
      if (sessionId === get().activeSessionId) {
        set({ matchesLogged });
      }
    },

    reset: () => {
      generation += 1;
      inFlightSync = null;
      lastReleasedId = null;
      syncRetry.reset();
      set({ ...IDLE_STATE, isBusy: false });
    },
  };
});
