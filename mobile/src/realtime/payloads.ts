/**
 * Server->client hub payloads, matching `backend/TiltGuard.API/Hubs/Payloads.cs`.
 *
 * SignalR hands over untyped JSON, so each payload is checked once here. A
 * reader returns `null` for something it cannot use; the caller then re-reads
 * the server's state rather than acting on half a message.
 */
import {
  parseActiveCooldown,
  toStrategyType,
  type ActiveCooldown,
  type RecommendedCooldown,
  type RiskFlag,
} from '@/src/api/sessions';

export type TiltAlertPayload = {
  /** 0.00-1.00 */
  tiltCoefficient: number;
  riskFlag: RiskFlag;
  consecutiveLosses: number;
  /** avg(post - pre) over the window */
  tiltTrajectory: number;
  /** `cooldownId === null` is advice at the Critical tier: show it, do not lock. */
  recommendedCooldownAction: RecommendedCooldown | null;
  evaluatedAtUtc: string;
};

/** Same fields as `activeCooldown` on `GET /sessions/active`. */
export type CooldownLockPayload = ActiveCooldown;

export type CooldownReleasePayload = {
  cooldownId: string;
  /** False when the watchdog released it. */
  complianceVerified: boolean;
};

export type SessionStatePayload = {
  sessionId: string;
  state: 'Idle' | 'InMatch' | 'Evaluating' | 'CooldownLocked';
  matchesLogged: number;
};

const RISK_FLAGS: readonly string[] = ['stable', 'elevated', 'critical', 'lockRequired'];

type Fields = Record<string, unknown>;

function toFields(source: unknown): Fields | null {
  return typeof source === 'object' && source !== null ? (source as Fields) : null;
}

function readRecommendedAction(source: unknown): RecommendedCooldown | null {
  const raw = toFields(source);
  if (!raw || typeof raw.durationSeconds !== 'number') {
    return null;
  }
  return {
    cooldownId: typeof raw.cooldownId === 'string' ? raw.cooldownId : null,
    strategyType: toStrategyType(raw.strategyType),
    durationSeconds: raw.durationSeconds,
    isMandatory: raw.isMandatory === true,
  };
}

export function readTiltAlert(source: unknown): TiltAlertPayload | null {
  const raw = toFields(source);
  if (
    !raw ||
    typeof raw.tiltCoefficient !== 'number' ||
    typeof raw.riskFlag !== 'string' ||
    !RISK_FLAGS.includes(raw.riskFlag) ||
    typeof raw.consecutiveLosses !== 'number' ||
    typeof raw.tiltTrajectory !== 'number' ||
    typeof raw.evaluatedAtUtc !== 'string'
  ) {
    return null;
  }
  return {
    tiltCoefficient: raw.tiltCoefficient,
    riskFlag: raw.riskFlag as RiskFlag,
    consecutiveLosses: raw.consecutiveLosses,
    tiltTrajectory: raw.tiltTrajectory,
    recommendedCooldownAction: readRecommendedAction(raw.recommendedCooldownAction),
    evaluatedAtUtc: raw.evaluatedAtUtc,
  };
}

export const readCooldownLockPayload = (source: unknown): CooldownLockPayload | null =>
  parseActiveCooldown(source);

export function readCooldownRelease(source: unknown): CooldownReleasePayload | null {
  const raw = toFields(source);
  return raw && typeof raw.cooldownId === 'string'
    ? { cooldownId: raw.cooldownId, complianceVerified: raw.complianceVerified === true }
    : null;
}

export function readSessionState(source: unknown): SessionStatePayload | null {
  const raw = toFields(source);
  return raw && typeof raw.sessionId === 'string' && typeof raw.matchesLogged === 'number'
    ? {
        sessionId: raw.sessionId,
        state: raw.state as SessionStatePayload['state'],
        matchesLogged: raw.matchesLogged,
      }
    : null;
}
