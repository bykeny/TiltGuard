/**
 * Authenticated fetch wrapper (§7): bearer injection + 401 -> refresh -> retry.
 *
 * Access tokens live 15 minutes (`JwtOptions.AccessTokenLifetimeMinutes`) while
 * a gaming session runs for hours, so silent rotation is what keeps a session
 * alive rather than a nicety. The rotation itself lives in `authStore`, where
 * every caller shares a single in-flight refresh — two parallel rotations would
 * trip server-side reuse detection (§1.3.4) and sign the user out everywhere.
 */
import { API_V1_URL } from './config';
import { ApiError } from './errors';
import { requestJson, type HttpResult, type RequestOptions } from './http';
import { isAccessTokenUsable } from './jwt';
import { getAuthEpoch, useAuthStore } from '@/src/stores/authStore';

/**
 * Returns an access token that is not about to expire, refreshing first if
 * needed. For the SignalR `accessTokenFactory`, which cannot retry a 401 itself.
 *
 * `rejectedToken` is one the server has already refused, whatever its `exp`
 * says. Throws `ApiError` when no usable token can be had right now.
 */
export async function getFreshAccessToken(rejectedToken: string | null = null): Promise<string> {
  const { accessToken, refreshSession } = useAuthStore.getState();
  if (isAccessTokenUsable(accessToken) && accessToken !== rejectedToken) {
    return accessToken;
  }

  const outcome = await refreshSession();
  switch (outcome.status) {
    case 'refreshed':
      return outcome.accessToken;
    case 'unavailable':
      throw outcome.error;
    case 'signedOut':
      throw new ApiError('TOKEN_EXPIRED', 'You have been signed out.', 401);
  }
}

function withBearer(
  options: RequestOptions,
  token: string | null
): RequestOptions {
  if (!token) {
    return options;
  }
  return {
    ...options,
    headers: { ...options.headers, Authorization: `Bearer ${token}` },
  };
}

/**
 * Issues an authenticated request against `/api/v1`.
 *
 * `path` is relative to the versioned prefix, e.g. `/sessions/start`.
 */
export async function apiFetch<T>(
  path: string,
  options: RequestOptions = {}
): Promise<HttpResult<T>> {
  const url = `${API_V1_URL}${path}`;
  const token = useAuthStore.getState().accessToken;
  const epoch = getAuthEpoch();

  try {
    return await requestJson<T>(url, withBearer(options, token));
  } catch (error) {
    const isExpiredAuth = error instanceof ApiError && error.status === 401;
    if (!isExpiredAuth || epoch !== getAuthEpoch()) {
      throw error;
    }

    // Another request may have rotated the pair while this one was in flight.
    const { accessToken: current, refreshSession } = useAuthStore.getState();
    let freshToken = current !== token ? current : null;
    if (!freshToken) {
      const outcome = await refreshSession();
      if (outcome.status === 'unavailable') {
        // Not the 401: the user is still signed in, the server is just away.
        throw outcome.error;
      }
      if (outcome.status === 'signedOut') {
        throw error;
      }
      freshToken = outcome.accessToken;
    }

    // Exactly one retry: a second 401 means the fresh token is being rejected
    // for a reason rotation cannot fix, so surface it instead of looping.
    return requestJson<T>(url, withBearer(options, freshToken));
  }
}

export const apiPost = <T>(path: string, body?: unknown, options: RequestOptions = {}) =>
  apiFetch<T>(path, { ...options, method: 'POST', body });

export const apiGet = <T>(path: string, options: RequestOptions = {}) =>
  apiFetch<T>(path, { ...options, method: 'GET' });
