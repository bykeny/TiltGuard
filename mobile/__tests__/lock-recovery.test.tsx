/** A release push can be lost. The lock screen must not stay up because of it. */
import { renderHook } from '@testing-library/react-native';
import { act } from 'react';

import { useSessionRecovery } from '@/src/realtime/useSessionRecovery';
import { useAuthStore } from '@/src/stores/authStore';
import { useSessionStore } from '@/src/stores/sessionStore';
import { accessToken, activeSession, cooldown } from './helpers/data';
import { setAppState } from './helpers/device';
import { server } from './helpers/server';
import { hub } from './helpers/signalr';

const ACTIVE = 'GET /sessions/active';

const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

beforeEach(() => jest.useFakeTimers());

afterEach(async () => {
  await act(() => useAuthStore.getState().logout());
  useSessionStore.getState().reset();
});

async function lockedApp(elapsed = 0) {
  const lock = cooldown({ elapsed });
  server.on(ACTIVE, activeSession({ matchesCount: 3, activeCooldown: lock }));
  await act(() => useAuthStore.getState().login(accessToken(), 'refresh-1'));
  renderHook(() => useSessionRecovery());
  await advance(0);
  expect(useSessionStore.getState().sessionState).toBe('CooldownLocked');
  return lock;
}

/** The server released the lock; no push is delivered. */
const releaseSilently = () => server.on(ACTIVE, activeSession({ matchesCount: 3 }));

const expectReleased = () =>
  expect(useSessionStore.getState()).toMatchObject({
    sessionState: 'InMatch',
    cooldownLock: null,
  });

test('once the countdown ends the app asks until the lock is gone', async () => {
  await lockedApp();
  const before = server.calls(ACTIVE).length;

  await advance(29_000);
  expect(server.calls(ACTIVE)).toHaveLength(before); // no polling during the countdown
  await advance(5_000);
  expect(useSessionStore.getState().sessionState).toBe('CooldownLocked'); // still held

  releaseSilently();
  await advance(4_000);
  expectReleased();

  const settled = server.calls(ACTIVE).length;
  await advance(60_000);
  expect(server.calls(ACTIVE)).toHaveLength(settled); // and then stops asking
});

test('returning from the background picks up a release that happened meanwhile', async () => {
  await lockedApp();
  releaseSilently();

  act(() => setAppState('background'));
  act(() => setAppState('active'));
  await advance(0);

  expectReleased();
});

test('a hub reconnect rejoins the session and picks up the release', async () => {
  await lockedApp();
  const connection = hub().connections[0];
  hub().invocations.length = 0;
  releaseSilently();

  act(() => connection.drop());
  act(() => connection.recover());
  await advance(0);

  expect(hub().invocations).toEqual([['JoinSession', 'session-1']]);
  expectReleased();
});

test('a pushed release clears the lock at once', async () => {
  const lock = await lockedApp();
  releaseSilently();

  act(() =>
    hub().connections[0].push('CooldownLockReleased', {
      cooldownId: lock.cooldownId,
      complianceVerified: false,
    })
  );

  expectReleased();
});
