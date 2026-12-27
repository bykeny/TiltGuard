/** Opening the app offline with an expired token: in, with an indicator that clears. */
import { act, renderRouter, screen } from 'expo-router/testing-library';

import { useAuthStore } from '@/src/stores/authStore';
import { expiredToken, rotatedPair } from './helpers/data';
import { storeTokens } from './helpers/device';
import { server } from './helpers/server';

const advance = (ms: number) => act(() => jest.advanceTimersByTimeAsync(ms));

beforeEach(() => jest.useFakeTimers());

afterEach(async () => {
  await act(() => useAuthStore.getState().logout());
});

test('stays signed in behind an offline banner until a refresh succeeds', async () => {
  storeTokens(expiredToken(), 'refresh-1');
  server.goOffline();

  renderRouter('./app', { initialUrl: '/' });
  await advance(50);

  expect(screen.getByText('Signed in as')).toBeTruthy();
  expect(screen.getByText('player@example.com')).toBeTruthy();
  expect(screen.getByText('Offline · reconnecting')).toBeTruthy();

  server.goOnline();
  server.on('POST /auth/refresh', rotatedPair());
  await advance(5_000);

  expect(screen.queryByText('Offline · reconnecting')).toBeNull();
  expect(screen.getByText('Signed in as')).toBeTruthy();
});
