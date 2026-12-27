/** History pages are cut from a list that grows while the user reads it. */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { FlatList } from 'react-native';

import HistoryScreen from '@/app/(app)/(tabs)/history';
import { useAuthStore } from '@/src/stores/authStore';
import { accessToken } from './helpers/data';
import { ok, server } from './helpers/server';

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useFocusEffect: (effect: () => void) => require('react').useEffect(effect, [effect]),
}));

const HISTORY = 'GET /matches/history';

const settle = () => act(() => jest.advanceTimersByTimeAsync(0));

const match = (n: number) => ({
  matchId: `match-${n}`,
  sessionId: 'session-1',
  gameType: 'cs2',
  matchOutcome: 'win',
  performanceScore: n,
  preMatchTiltLevel: 2,
  postMatchTiltLevel: 2,
  loggedAt: new Date(Date.UTC(2026, 0, 1, 12, n)).toISOString(),
});

/** A `MatchHistoryResponse`. */
const page = (
  number: number,
  matches: number[],
  { hasMore = false, historyLimit = null as number | null } = {}
) => ok({ items: matches.map(match), page: number, hasMore, historyLimit });

const shownIds = () =>
  (screen.UNSAFE_getByType(FlatList).props.data as { matchId: string }[]).map((m) => m.matchId);

beforeEach(async () => {
  jest.useFakeTimers();
  await useAuthStore.getState().login(accessToken(), 'refresh-1');
});

afterEach(async () => {
  await useAuthStore.getState().logout();
});

test('Load more skips matches already shown after new ones shifted the pages', async () => {
  server.on(HISTORY, (request) =>
    // Two matches were logged between the pages, so page 2 starts two rows early.
    request.query.includes('page=1&')
      ? page(1, [6, 5, 4], { hasMore: true })
      : page(2, [5, 4, 3, 2])
  );
  render(<HistoryScreen />);
  await settle();

  fireEvent.press(screen.getByText('Load more'));
  await settle();

  expect(shownIds()).toEqual(['match-6', 'match-5', 'match-4', 'match-3', 'match-2']);
  expect(screen.queryByText('Load more')).toBeNull();
  expect(server.calls(HISTORY).map((r) => r.query)).toEqual([
    '?page=1&pageSize=20',
    '?page=2&pageSize=20',
  ]);
});

test('a failed Load more keeps the list and can be retried', async () => {
  server.on(HISTORY, page(1, [3, 2], { hasMore: true }));
  render(<HistoryScreen />);
  await settle();
  server.goOffline();

  fireEvent.press(screen.getByText('Load more'));
  await settle();
  expect(shownIds()).toEqual(['match-3', 'match-2']);
  expect(screen.getByText(/Cannot reach the TiltGuard server/)).toBeTruthy();

  server.goOnline();
  server.on(HISTORY, page(2, [1]));
  fireEvent.press(screen.getByText('Retry'));
  await settle();
  expect(shownIds()).toEqual(['match-3', 'match-2', 'match-1']);
});

test('the free limit is stated, with no upgrade button', async () => {
  server.on(HISTORY, page(1, [2, 1], { historyLimit: 10 }));
  render(<HistoryScreen />);
  await settle();

  expect(screen.getByText('The Free plan shows your last 10 matches.')).toBeTruthy();
  expect(screen.queryByText('Unlock full history')).toBeNull();
});
