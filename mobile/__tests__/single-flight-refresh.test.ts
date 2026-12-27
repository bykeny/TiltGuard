/**
 * Two rotations of one refresh token look like theft to the server, which then
 * revokes the session (§1.3.4). Everything must share one.
 */
import { startApp } from './helpers/app';
import { accessToken, rotatedPair } from './helpers/data';
import { storage } from './helpers/device';
import { deferred, failure, noContent, server, type Reply } from './helpers/server';
import { hub } from './helpers/signalr';

const REFRESH = 'POST /auth/refresh';

beforeEach(() => jest.useFakeTimers());

const flush = () => jest.advanceTimersByTimeAsync(0);

test('REST calls and the hub connecting at once share one refresh', async () => {
  const stale = accessToken(-60);
  const next = accessToken();
  const reply = deferred<Reply>();
  server.on(REFRESH, () => reply.promise);
  server.on('GET /sessions/active', (request) =>
    request.bearer === next ? noContent : failure(401, 'TOKEN_EXPIRED')
  );
  const { auth, api, hub: tiltHub } = startApp();
  await auth.getState().login(stale, 'refresh-1');

  const calls = Promise.all([api.apiGet('/sessions/active'), api.apiGet('/sessions/active')]);
  tiltHub.connect('session-1');
  await flush();
  reply.resolve(rotatedPair(next));
  const results = await calls;
  await flush();

  expect(server.calls(REFRESH)).toHaveLength(1);
  expect(results.map((result) => result.status)).toEqual([204, 204]);
  expect(hub().connections).toHaveLength(1);
  expect(hub().connections[0].token).toBe(next);
  tiltHub.disconnect();
});

test('a 401 that arrives after the pair was already rotated does not rotate again', async () => {
  const first = accessToken();
  const next = accessToken();
  const slow = deferred<Reply>();
  server.on(REFRESH, rotatedPair(next));
  server.on('GET /slow', (request) => (request.bearer === next ? noContent : slow.promise));
  const { auth, api } = startApp();
  await auth.getState().login(first, 'refresh-1');

  const call = api.apiGet('/slow');
  await auth.getState().refreshSession();
  slow.resolve(failure(401, 'TOKEN_EXPIRED'));

  await expect(call).resolves.toMatchObject({ status: 204 });
  expect(server.calls(REFRESH)).toHaveLength(1);
});

test('signing out during a refresh stays signed out', async () => {
  const stale = accessToken(-60);
  const reply = deferred<Reply>();
  server.on(REFRESH, () => reply.promise);
  const { auth } = startApp();
  await auth.getState().login(stale, 'refresh-1');

  const refreshing = auth.getState().refreshSession();
  await flush();
  const signedOut = auth.getState().logout();
  await flush();

  // Signed out here at once, but the server is not told until the refresh is done:
  // revoking first would make it present a token the server no longer knows.
  expect(auth.getState().isAuthenticated).toBe(false);
  expect(server.calls('POST /auth/logout')).toHaveLength(0);

  reply.resolve(rotatedPair());
  await signedOut;
  await flush();

  await expect(refreshing).resolves.toEqual({ status: 'signedOut' });
  expect(auth.getState()).toMatchObject({ isAuthenticated: false, accessToken: null });
  expect(storage().size).toBe(0);
  expect(server.calls('POST /auth/logout')).toHaveLength(1);
});

test('an old refresh that is rejected does not sign out the next user', async () => {
  const reply = deferred<Reply>();
  server.on(REFRESH, () => reply.promise);
  const { auth } = startApp();
  await auth.getState().login(accessToken(-60), 'refresh-1');
  void auth.getState().refreshSession();
  await flush();

  const next = accessToken();
  await auth.getState().login(next, 'refresh-other');
  reply.resolve(failure(401, 'TOKEN_EXPIRED'));
  await flush();

  expect(auth.getState()).toMatchObject({ isAuthenticated: true, accessToken: next });
  expect(storage().get('tiltguard.refreshToken')).toBe('refresh-other');
});
