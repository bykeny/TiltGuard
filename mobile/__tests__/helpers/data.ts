/** Server answers in the shapes `backend/TiltGuard.API/Contracts` defines. */
import { ok, type Reply } from './server';

let tokenId = 0;

/** An access token the app can read; only the server would check the signature. */
export function accessToken(expiresInSeconds = 900): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const claims = {
    sub: 'user-1',
    email: 'player@example.com',
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
    jti: ++tokenId,
  };
  return `${encode({ alg: 'HS256' })}.${encode(claims)}.signature`;
}

export const expiredToken = () => accessToken(-60);

export function rotatedPair(access = accessToken(), refresh = 'refresh-2'): Reply {
  return ok({ accessToken: access, refreshToken: refresh });
}

const at = (offsetSeconds: number) => new Date(Date.now() + offsetSeconds * 1000).toISOString();

/** A lock that began `elapsed` seconds ago, with the server's 80% and grace rules. */
export function cooldown({ id = 'cooldown-1', duration = 30, elapsed = 0 } = {}) {
  return {
    cooldownId: id,
    strategyType: 'breathing' as const,
    durationSeconds: duration,
    startedAtUtc: at(-elapsed),
    unlockAtUtc: at(duration * 0.8 - elapsed),
    lockExpiresAtUtc: at(duration - elapsed),
    autoReleaseAtUtc: at(duration + 120 - elapsed),
    coachMessage: '3 losses in a row.',
  };
}

export function activeSession({
  matchesCount = 0,
  activeCooldown = null as ReturnType<typeof cooldown> | null,
} = {}) {
  return ok({
    sessionId: 'session-1',
    gameType: 'cs2',
    startTime: at(-600),
    matchesCount,
    activeCooldown,
  });
}

export function matchLogged(matchId = 'match-1') {
  return {
    status: 201,
    body: {
      matchId,
      loggedAt: at(0),
      tiltEvaluation: {
        tiltCoefficient: 0.42,
        riskFlag: 'elevated',
        windowSize: 1,
        consecutiveLosses: 1,
        tiltTrajectory: 1,
        recommendedCooldown: null,
      },
    },
  };
}

export const draft = {
  matchOutcome: 'loss' as const,
  performanceScore: 40,
  preMatchTiltLevel: 2,
  postMatchTiltLevel: 4,
};
