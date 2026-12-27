/**
 * The real routes and layouts, from the live session screen on: where ending a
 * session leads (§3.5), including when the answer is a lock or never arrives.
 */
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

import { useAuthStore } from '@/src/stores/authStore';
import { useSessionStore } from '@/src/stores/sessionStore';
import { accessToken, activeSession, cooldown } from './helpers/data';
import { failure, LOST, noContent, ok, server } from './helpers/server';

const ACTIVE = 'GET /sessions/active';
const END = 'POST /sessions/end';

const settle = () => act(() => jest.advanceTimersByTimeAsync(50));

beforeEach(() => jest.useFakeTimers());

afterEach(async () => {
  await act(() => useAuthStore.getState().logout());
  useSessionStore.getState().reset();
});

async function openApp(url: string) {
  await act(() => useAuthStore.getState().login(accessToken(), 'refresh-1'));
  renderRouter('./app', { initialUrl: url });
  await settle();
}

async function openLiveSession() {
  server.on(ACTIVE, activeSession({ matchesCount: 3 }));
  await openApp('/');
  fireEvent.press(screen.getByText('Resume session'));
  await settle();
  expect(screen).toHavePathname('/session/active');
}

async function endSession() {
  fireEvent.press(screen.getByText('End session'));
  await settle();
}

const summary = {
  sessionId: 'session-1',
  endTime: new Date().toISOString(),
  summary: {
    matchesPlayed: 7,
    wins: 3,
    losses: 4,
    avgPerformanceScore: 61.4,
    peakTiltLevel: 5,
    cooldownsTriggered: 2,
    cooldownsComplied: 1,
  },
};

test('ending a session shows its summary, not the dashboard', async () => {
  await openLiveSession();
  server.on(END, ok(summary));
  server.on(ACTIVE, noContent);

  await endSession();

  expect(screen).toHavePathname('/session/summary');
  expect(screen.getByText('Session complete')).toBeTruthy();
  expect(screen.getByText('3 / 4')).toBeTruthy();
  expect(screen.getByText('5 / 5')).toBeTruthy();
  expect(screen.getByText('61')).toBeTruthy();
});

test('a 423 while ending moves to the lock screen', async () => {
  await openLiveSession();
  const lock = cooldown({ elapsed: 5 });
  server.on(END, failure(423, 'COOLDOWN_LOCK_ACTIVE', lock));
  server.on(ACTIVE, activeSession({ matchesCount: 3, activeCooldown: lock }));

  await endSession();

  expect(screen).toHavePathname('/session/cooldown');
  expect(screen.getByText('Cooldown locked')).toBeTruthy();
});

test('a lost reply, with the session ended on the server, goes to the dashboard', async () => {
  await openLiveSession();
  server.on(END, () => {
    throw LOST;
  });
  server.on(ACTIVE, noContent);

  await endSession();

  expect(screen).toHavePathname('/');
  expect(useSessionStore.getState().activeSessionId).toBeNull();
});

test('a lost reply, with the session still open, stays put and says so', async () => {
  await openLiveSession();
  server.on(END, () => {
    throw LOST;
  });

  await endSession();

  expect(screen).toHavePathname('/session/active');
  expect(screen.getByText(/Cannot reach the TiltGuard server/)).toBeTruthy();
});

test.each([
  ['no params', '/session/summary'],
  ['half of them', '/session/summary?matchesPlayed=3&wins=1'],
])('the summary with %s redirects to the dashboard', async (_case, url) => {
  await openApp(url);

  expect(screen).toHavePathname('/');
  expect(screen.queryByText('Session complete')).toBeNull();
});

test('with payments off, a deep link cannot open the paywall', async () => {
  await openApp('/paywall');

  expect(screen.queryByText('Unlock TiltGuard Pro')).toBeNull();
});
