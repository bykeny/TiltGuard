/** Staying signed in (§1.3): only the server saying no ends a session. */
import { startApp } from './helpers/app';
import { accessToken, expiredToken, rotatedPair } from './helpers/data';
import { storage, storedRefreshToken, storeTokens } from './helpers/device';
import { deferred, failure, server, type Reply } from './helpers/server';

const REFRESH = 'POST /auth/refresh';

beforeEach(() => jest.useFakeTimers());

async function launchWithExpiredToken() {
  const expired = expiredToken();
  storeTokens(expired, 'refresh-1');
  const app = startApp();
  await app.auth.getState().initializeAuth();
  return { ...app, expired };
}

test('a usable stored token signs in without a refresh', async () => {
  storeTokens(accessToken(), 'refresh-1');
  const { auth } = startApp();

  await auth.getState().initializeAuth();

  expect(auth.getState()).toMatchObject({ isAuthenticated: true, isLoading: false });
  expect(server.calls(REFRESH)).toHaveLength(0);
});

test('an expired token is refreshed at startup, presenting both stored tokens', async () => {
  const next = accessToken();
  server.on(REFRESH, rotatedPair(next, 'refresh-2'));

  const { auth, expired } = await launchWithExpiredToken();

  expect(server.calls(REFRESH)).toEqual([
    expect.objectContaining({ bearer: expired, body: { refreshToken: 'refresh-1' } }),
  ]);
  expect(auth.getState()).toMatchObject({
    isAuthenticated: true,
    accessToken: next,
    connectionIssue: null,
  });
  expect(storedRefreshToken()).toBe('refresh-2');
});

test('offline at startup stays signed in, and recovers by itself once back online', async () => {
  server.goOffline();

  const { auth } = await launchWithExpiredToken();

  expect(auth.getState()).toMatchObject({ isAuthenticated: true, connectionIssue: 'offline' });
  expect(storedRefreshToken()).toBe('refresh-1');

  server.goOnline();
  server.on(REFRESH, rotatedPair());
  await jest.advanceTimersByTimeAsync(2_000); // the first backoff delay

  expect(auth.getState()).toMatchObject({ isAuthenticated: true, connectionIssue: null });
  expect(storedRefreshToken()).toBe('refresh-2');
});

test('returning to the foreground retries without waiting for the backoff', async () => {
  server.goOffline();
  const { auth } = await launchWithExpiredToken();
  server.goOnline();
  server.on(REFRESH, rotatedPair());

  auth.getState().retryPendingRefresh();
  await jest.advanceTimersByTimeAsync(0);

  expect(auth.getState().connectionIssue).toBeNull();
});

test('a slow refresh does not hold the splash past four seconds', async () => {
  const reply = deferred<Reply>();
  server.on(REFRESH, () => reply.promise);
  storeTokens(expiredToken(), 'refresh-1');
  const { auth } = startApp();

  const started = auth.getState().initializeAuth();
  await jest.advanceTimersByTimeAsync(3_999);
  expect(auth.getState().isLoading).toBe(true);
  await jest.advanceTimersByTimeAsync(1);
  await started;

  expect(auth.getState()).toMatchObject({
    isLoading: false,
    isAuthenticated: true,
    connectionIssue: 'offline',
  });

  reply.resolve(rotatedPair());
  await jest.advanceTimersByTimeAsync(0);
  expect(auth.getState().connectionIssue).toBeNull();
});

test.each([
  [401, 'TOKEN_EXPIRED'],
  [401, 'REFRESH_REUSE_DETECTED'],
  [400, 'VALIDATION_FAILED'],
])('a definitive %i %s signs out and clears the stored tokens', async (status, code) => {
  server.on(REFRESH, failure(status, code));

  const { auth } = await launchWithExpiredToken();

  expect(auth.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
  expect(storage().size).toBe(0);
});

test.each([
  [400, 'UNKNOWN'],
  [403, 'FORBIDDEN'],
  [429, 'RATE_LIMITED'],
  [500, 'INTERNAL_ERROR'],
  [503, 'SERVICE_UNAVAILABLE'],
])('a %i %s is not a rejection: still signed in', async (status, code) => {
  server.on(REFRESH, failure(status, code));

  const { auth } = await launchWithExpiredToken();

  expect(auth.getState()).toMatchObject({ isAuthenticated: true, connectionIssue: 'unavailable' });
  expect(storedRefreshToken()).toBe('refresh-1');
});

test('Retry-After is honoured, including by callers that ask again sooner', async () => {
  server.on(REFRESH, { ...failure(429, 'RATE_LIMITED'), headers: { 'Retry-After': '30' } });
  const { auth } = await launchWithExpiredToken();
  server.on(REFRESH, rotatedPair());

  await auth.getState().refreshSession();
  await jest.advanceTimersByTimeAsync(29_000);
  expect(server.calls(REFRESH)).toHaveLength(1);

  await jest.advanceTimersByTimeAsync(2_000);
  expect(server.calls(REFRESH)).toHaveLength(2);
  expect(auth.getState().connectionIssue).toBeNull();
});
