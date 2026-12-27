/** Opening the app with a revoked session: straight to the login screen. */
import { act, renderRouter, screen } from 'expo-router/testing-library';

import { expiredToken } from './helpers/data';
import { storage, storeTokens } from './helpers/device';
import { failure, server } from './helpers/server';

test('a rejected refresh at startup lands on login with nothing stored', async () => {
  jest.useFakeTimers();
  storeTokens(expiredToken(), 'refresh-1');
  server.on('POST /auth/refresh', failure(401, 'TOKEN_EXPIRED'));

  renderRouter('./app', { initialUrl: '/' });
  await act(() => jest.advanceTimersByTimeAsync(50));

  expect(screen).toHavePathname('/login');
  expect(screen.queryByText('Signed in as')).toBeNull();
  expect(storage().size).toBe(0);
});
