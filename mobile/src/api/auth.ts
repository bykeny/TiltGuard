/**
 * Auth REST calls (§3.1-3.3).
 *
 * None of these may trigger a refresh, so they talk to the transport primitive
 * directly rather than through `client.ts`.
 */
import { AUTH_ENDPOINTS, LOGOUT_TIMEOUT_MS } from './config';
import { networkError } from './errors';
import { requestJson } from './http';

/** §3.1/§3.2 success body — login and register return the same shape. */
export type AuthTokenResponse = {
  userId: string;
  email: string;
  premiumStatus: string;
  accessToken: string;
  accessTokenExpiresAtUtc: string;
  refreshToken: string;
  refreshTokenExpiresAtUtc: string;
};

/** §3.3 success body — a rotated pair, without the user projection. */
export type RefreshTokenResponse = {
  accessToken: string;
  accessTokenExpiresAtUtc: string;
  refreshToken: string;
  refreshTokenExpiresAtUtc: string;
};

export type Credentials = {
  email: string;
  password: string;
};

function normalize(credentials: Credentials) {
  return {
    email: credentials.email.trim().toLowerCase(),
    password: credentials.password,
  };
}

/**
 * The logout still on its way to the server, if any. The server revokes by
 * user, so a logout that arrives after the same user signed in again would
 * revoke the new refresh token; signing in waits for it.
 */
let pendingLogout: Promise<void> = Promise.resolve();

/**
 * POST /api/v1/auth/logout. Accepts an expired access token. Best effort: never
 * rejects, because signing out locally must not depend on it.
 *
 * `after` is a refresh that is still in flight; revoking first would let it
 * present a token the server no longer knows.
 */
export function logout(accessToken: string, after?: Promise<unknown> | null): Promise<void> {
  pendingLogout = (async () => {
    try {
      await after;
      await requestJson<null>(AUTH_ENDPOINTS.logout, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        timeoutMs: LOGOUT_TIMEOUT_MS,
      });
    } catch (error) {
      console.warn('[auth] server logout failed; signed out locally only:', error);
    }
  })();
  return pendingLogout;
}

/** POST /api/v1/auth/login (§3.2). Throws `ApiError` on any non-200. */
export async function login(credentials: Credentials): Promise<AuthTokenResponse> {
  await pendingLogout;
  const { data } = await requestJson<AuthTokenResponse>(AUTH_ENDPOINTS.login, {
    method: 'POST',
    body: normalize(credentials),
  });
  return data;
}

/** POST /api/v1/auth/register (§3.1). Resolves on 201 with the same shape. */
export async function register(credentials: Credentials): Promise<AuthTokenResponse> {
  await pendingLogout;
  const { data } = await requestJson<AuthTokenResponse>(AUTH_ENDPOINTS.register, {
    method: 'POST',
    body: normalize(credentials),
  });
  return data;
}

/**
 * POST /api/v1/auth/refresh (§3.3). The expired access token rides along in
 * the Authorization header — the server needs its `sub` claim to identify the
 * user for reuse detection (§1.3.4).
 */
export async function refresh(
  refreshToken: string,
  expiredAccessToken: string
): Promise<RefreshTokenResponse> {
  const { data } = await requestJson<RefreshTokenResponse>(AUTH_ENDPOINTS.refresh, {
    method: 'POST',
    body: { refreshToken },
    headers: { Authorization: `Bearer ${expiredAccessToken}` },
  });
  if (typeof data?.accessToken !== 'string' || typeof data.refreshToken !== 'string') {
    throw networkError(); // JSON, but not from our server
  }
  return data;
}
