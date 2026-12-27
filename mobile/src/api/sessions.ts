/**
 * Session + match-logging REST calls (§3.4-3.6) and the domain vocabulary the
 * UI renders from.
 *
 * Wire strings match the DDL's Postgres enum labels (snake_case), except
 * `RiskFlag`, which is API/hub-only and camelCase — see the backend's
 * `ApiEnumMapping`.
 */
import { apiGet, apiPost } from './client';
import { parseUtc } from './clock';
import { networkError } from './errors';

export type GameType =
  | 'cs2'
  | 'lol'
  | 'valorant'
  | 'dota2'
  | 'tanki_online'
  | 'rocket_league'
  | 'apex_legends'
  | 'fortnite'
  | 'other';

export type MatchOutcome = 'win' | 'loss';

export type RiskFlag = 'stable' | 'elevated' | 'critical' | 'lockRequired';

export type StrategyType = 'breathing' | 'stretching' | 'hydration';

/** Display metadata for the dashboard picker, in spec order. */
export const GAME_CATALOG: { id: GameType; label: string; short: string }[] = [
  { id: 'cs2', label: 'CS2', short: 'CS' },
  { id: 'lol', label: 'League of Legends', short: 'LoL' },
  { id: 'valorant', label: 'Valorant', short: 'VAL' },
  { id: 'dota2', label: 'Dota 2', short: 'DOTA' },
  { id: 'tanki_online', label: 'Tanki Online', short: 'TO' },
  { id: 'rocket_league', label: 'Rocket League', short: 'RL' },
  { id: 'apex_legends', label: 'Apex Legends', short: 'APEX' },
  { id: 'fortnite', label: 'Fortnite', short: 'FN' },
  { id: 'other', label: 'Other', short: '—' },
];

const GAME_LABELS = new Map(GAME_CATALOG.map((game) => [game.id, game.label]));

export function gameLabel(gameType: string | null): string {
  if (!gameType) {
    return 'Session';
  }
  return GAME_LABELS.get(gameType as GameType) ?? gameType;
}

/** §3.4 `201 Created`. */
export type SessionStartResponse = {
  sessionId: string;
  gameType: GameType;
  startTime: string;
  isActive: boolean;
};

export type SessionSummary = {
  matchesPlayed: number;
  wins: number;
  losses: number;
  avgPerformanceScore: number;
  peakTiltLevel: number;
  cooldownsTriggered: number;
  cooldownsComplied: number;
};

/** §3.5 `200 OK`. */
export type SessionEndResponse = {
  sessionId: string;
  endTime: string;
  summary: SessionSummary;
};

export type RecommendedCooldown = {
  /** `null` when `isMandatory` is false: advice, not a lock. */
  cooldownId: string | null;
  strategyType: StrategyType;
  durationSeconds: number;
  isMandatory: boolean;
};

/**
 * §3.6 embeds the tilt evaluation in the 201 so the UI can react even if the
 * parallel SignalR push is late or lost.
 */
export type TiltEvaluation = {
  tiltCoefficient: number;
  riskFlag: RiskFlag;
  windowSize: number;
  consecutiveLosses: number;
  /** avg(post - pre) over the window; same value as the push carries. */
  tiltTrajectory: number;
  recommendedCooldown: RecommendedCooldown | null;
};

export type MatchLogResponse = {
  matchId: string;
  loggedAt: string;
  tiltEvaluation: TiltEvaluation;
};

/**
 * A standing lock and its deadlines: `activeCooldown` on `GET /sessions/active`
 * and the `CooldownLockEngaged` push, which carry the same fields.
 */
export type ActiveCooldown = {
  cooldownId: string;
  strategyType: StrategyType;
  durationSeconds: number;
  startedAtUtc: string;
  /** 80% elapsed: the server accepts a confirmation from here on. */
  unlockAtUtc: string;
  /** 100% elapsed. Still locked: only a confirmation or the auto-release ends it. */
  lockExpiresAtUtc: string;
  /** The server gives up waiting and releases it, not counted as completed. */
  autoReleaseAtUtc: string;
  coachMessage: string;
};

/** `GET /sessions/active`. */
export type ActiveSession = {
  sessionId: string;
  gameType: GameType;
  startTime: string;
  matchesCount: number;
  activeCooldown: ActiveCooldown | null;
};

export type LogMatchRequest = {
  sessionId: string;
  /** Made once per match and repeated on a retry, so a retry never logs twice. */
  clientMatchId: string;
  matchOutcome: MatchOutcome;
  /** 0.00-100.00 */
  performanceScore: number;
  /** int 1-5 */
  preMatchTiltLevel: number;
  /** int 1-5 */
  postMatchTiltLevel: number;
};

/** POST /api/v1/sessions/start. 409 `SESSION_ALREADY_ACTIVE` carries the id. */
export async function startSession(gameType: GameType): Promise<SessionStartResponse> {
  const { data } = await apiPost<SessionStartResponse>('/sessions/start', { gameType });
  return data;
}

/** POST /api/v1/sessions/end. 423 while a mandatory cooldown is unresolved. */
export async function endSession(sessionId: string): Promise<SessionEndResponse> {
  const { data } = await apiPost<SessionEndResponse>('/sessions/end', { sessionId });
  return data;
}

/** POST /api/v1/matches/log. 423 is the lock enforcement mechanism itself. */
export async function logMatch(request: LogMatchRequest): Promise<MatchLogResponse> {
  const { data } = await apiPost<MatchLogResponse>('/matches/log', request);
  return data;
}

const STRATEGY_TYPES: readonly string[] = ['breathing', 'stretching', 'hydration'];

/** An unknown strategy still has to render something: breathing needs no props. */
export function toStrategyType(value: unknown): StrategyType {
  return typeof value === 'string' && STRATEGY_TYPES.includes(value)
    ? (value as StrategyType)
    : 'breathing';
}

/** Checks a lock off the wire. `null` if anything the lock screen needs is missing. */
export function parseActiveCooldown(source: unknown): ActiveCooldown | null {
  const raw = (source ?? {}) as Partial<Record<keyof ActiveCooldown, unknown>>;
  const { cooldownId, durationSeconds, startedAtUtc, unlockAtUtc, lockExpiresAtUtc } = raw;
  const { autoReleaseAtUtc, coachMessage } = raw;
  const isTimestamp = (value: unknown): value is string =>
    typeof value === 'string' && Number.isFinite(parseUtc(value));

  if (
    typeof cooldownId !== 'string' ||
    typeof durationSeconds !== 'number' ||
    !isTimestamp(startedAtUtc) ||
    !isTimestamp(unlockAtUtc) ||
    !isTimestamp(lockExpiresAtUtc) ||
    !isTimestamp(autoReleaseAtUtc)
  ) {
    return null;
  }

  return {
    cooldownId,
    strategyType: toStrategyType(raw.strategyType),
    durationSeconds,
    startedAtUtc,
    unlockAtUtc,
    lockExpiresAtUtc,
    autoReleaseAtUtc,
    coachMessage: typeof coachMessage === 'string' ? coachMessage : 'Step away from the queue.',
  };
}

/**
 * GET /api/v1/sessions/active. `null` only when the server says so (204);
 * an answer that does not make sense throws instead of ending the session.
 */
export async function getActiveSession(): Promise<ActiveSession | null> {
  const { status, data } = await apiGet<ActiveSession | null>('/sessions/active');
  if (status === 204) {
    return null;
  }

  const activeCooldown = parseActiveCooldown(data?.activeCooldown);
  if (typeof data?.sessionId !== 'string' || (data.activeCooldown && !activeCooldown)) {
    throw networkError();
  }
  return { ...data, activeCooldown };
}
