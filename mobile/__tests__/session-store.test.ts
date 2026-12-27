/** The server's state wins (§7), and a retried match is never a second match. */
import { startApp } from './helpers/app';
import { accessToken, activeSession, cooldown, draft, matchLogged } from './helpers/data';
import { deferred, failure, LOST, noContent, server, type Reply } from './helpers/server';

const ACTIVE = 'GET /sessions/active';
const LOG = 'POST /matches/log';

beforeEach(() => jest.useFakeTimers());

async function signedIn() {
  const app = startApp();
  await app.auth.getState().login(accessToken(), 'refresh-1');
  return app;
}

async function inSession(matchesCount = 0) {
  server.on(ACTIVE, activeSession({ matchesCount }));
  const app = await signedIn();
  await app.session.getState().syncActiveSession();
  return app;
}

test('a sync rebuilds a session and its lock from the server', async () => {
  const lock = cooldown({ elapsed: 10 });
  server.on(ACTIVE, activeSession({ matchesCount: 3, activeCooldown: lock }));
  const { session } = await signedIn();

  await expect(session.getState().syncActiveSession()).resolves.toBe(true);

  expect(session.getState()).toMatchObject({
    activeSessionId: 'session-1',
    gameType: 'cs2',
    matchesLogged: 3,
    sessionState: 'CooldownLocked',
    cooldownLock: { ...lock, isProvisional: false },
  });
});

test('a sync clears what the server says is over', async () => {
  const { session } = await inSession();
  server.on(ACTIVE, noContent);

  await session.getState().syncActiveSession();

  expect(session.getState()).toMatchObject({ activeSessionId: null, sessionState: 'Idle' });
});

test('a failed sync changes nothing and tries again', async () => {
  const { session } = await inSession(2);
  server.on(ACTIVE, failure(500, 'INTERNAL_ERROR'));

  await expect(session.getState().syncActiveSession()).resolves.toBe(false);
  expect(session.getState()).toMatchObject({ activeSessionId: 'session-1', matchesLogged: 2 });

  server.on(ACTIVE, activeSession({ matchesCount: 5 }));
  await jest.advanceTimersByTimeAsync(2_000);
  expect(session.getState().matchesLogged).toBe(5);
});

test('an answer read before a lock was pushed does not undo it', async () => {
  const { session } = await inSession();
  const stale = deferred<Reply>();
  const lock = cooldown();
  let reads = 0;
  server.on(ACTIVE, () =>
    ++reads === 1 ? stale.promise : activeSession({ activeCooldown: lock })
  );

  const sync = session.getState().syncActiveSession();
  await jest.advanceTimersByTimeAsync(0);
  session.getState().engageCooldown(lock);
  stale.resolve(activeSession());
  await sync;

  expect(session.getState().sessionState).toBe('CooldownLocked');
  expect(reads).toBe(2);
});

test('a retry after a lost reply repeats the same match id and values', async () => {
  const { session } = await inSession();
  server.on(LOG, () => {
    throw LOST;
  });

  await expect(session.getState().logMatch(draft)).rejects.toMatchObject({ status: 0 });
  expect(session.getState().pendingMatch).toMatchObject({ draft });

  // Edited values must not travel under an id the server may already hold.
  server.on(LOG, matchLogged());
  server.on(ACTIVE, activeSession({ matchesCount: 1 }));
  await session.getState().logMatch({ ...draft, matchOutcome: 'win', performanceScore: 99 });
  await jest.advanceTimersByTimeAsync(0);

  const [first, retry] = server.calls(LOG).map((request) => request.body);
  expect(retry).toEqual(first);
  expect(retry.clientMatchId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/);
  expect(session.getState()).toMatchObject({ pendingMatch: null, matchesLogged: 1 });

  await session.getState().logMatch(draft);
  expect(server.calls(LOG)[2].body.clientMatchId).not.toBe(first.clientMatchId);
});

test.each([500, 429])('a %i leaves the match pending under its id', async (status) => {
  const { session } = await inSession();
  server.on(LOG, failure(status, 'X'));

  await expect(session.getState().logMatch(draft)).rejects.toMatchObject({ status });

  expect(session.getState().pendingMatch).not.toBeNull();
});

test('a refusal is final: the next submission is a new match', async () => {
  const { session } = await inSession();
  server.on(LOG, failure(400, 'VALIDATION_FAILED'));

  await expect(session.getState().logMatch(draft)).rejects.toMatchObject({ status: 400 });
  expect(session.getState().pendingMatch).toBeNull();

  await expect(session.getState().logMatch(draft)).rejects.toBeDefined();
  const [first, second] = server.calls(LOG).map((request) => request.body.clientMatchId);
  expect(second).not.toBe(first);
});

test('a 423 on logging shows the lock the server holds', async () => {
  const { session } = await inSession(3);
  const lock = cooldown({ elapsed: 5 });
  server.on(LOG, failure(423, 'COOLDOWN_LOCK_ACTIVE', lock));
  server.on(ACTIVE, activeSession({ matchesCount: 3, activeCooldown: lock }));

  await expect(session.getState().logMatch(draft)).rejects.toMatchObject({ status: 423 });

  expect(session.getState()).toMatchObject({
    sessionState: 'CooldownLocked',
    pendingMatch: null,
    cooldownLock: { cooldownId: 'cooldown-1', isProvisional: false },
  });
});
