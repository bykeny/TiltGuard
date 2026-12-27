/**
 * End-to-end smoke test of a running API: REST and SignalR, one user's whole journey.
 *
 *   node scripts/smoke.mjs [api-url]          default: http://localhost:5191, or SMOKE_API_URL
 *
 * The API must run with short test cooldowns, or the script would wait minutes for the 80% mark:
 *
 *   TiltEngine__CooldownDurationOverrideSeconds=30
 *
 * Needs Node 22 and `npm ci` in mobile/ (the SignalR client is borrowed from there, so the
 * repository root needs no packages of its own). It creates one throwaway account per run, so
 * point it at a development or disposable database, not at production.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';

const signalR = createRequire(new URL('../mobile/package.json', import.meta.url))('@microsoft/signalr');

const API = (process.argv[2] ?? process.env.SMOKE_API_URL ?? 'http://localhost:5191').replace(/\/+$/, '');
const MAX_TEST_COOLDOWN_SECONDS = 60;

const account = { email: `smoke-${randomUUID()}@example.com`, password: `Smoke-${randomUUID()}-1A` };
let tokens = null;
let hub = null;
const pushes = [];

async function call(method, path, { body, bearer = tokens?.accessToken } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function expect(status, method, path, options) {
  const result = await call(method, path, options);
  const hint = result.status === 429 ? ' (rate limited: wait a minute and run again)' : '';
  assert.equal(result.status, status, `${method} ${path}: ${result.status} ${JSON.stringify(result.body)}${hint}`);
  return result.body;
}

async function step(name, work) {
  const startedAt = Date.now();
  try {
    const result = await work();
    console.log(`  ok    ${name} (${Date.now() - startedAt} ms)`);
    return result;
  } catch (error) {
    console.log(`  FAIL  ${name}`);
    throw error;
  }
}

async function pushed(event, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = pushes.find((push) => push.event === event);
    if (found) return found.payload;
    assert.ok(Date.now() < deadline, `no ${event} push within ${timeoutMs} ms`);
    await sleep(50);
  }
}

async function journey() {
  await step('health', async () => {
    const response = await fetch(`${API}/health`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
  });

  await step('register', async () => {
    tokens = await expect(201, 'POST', '/api/v1/auth/register', { body: account, bearer: null });
  });

  await step('login', async () => {
    tokens = await expect(200, 'POST', '/api/v1/auth/login', { body: account, bearer: null });
  });

  await step('refresh rotates the token pair', async () => {
    const rotated = await expect(200, 'POST', '/api/v1/auth/refresh', {
      body: { refreshToken: tokens.refreshToken },
    });
    assert.notEqual(rotated.refreshToken, tokens.refreshToken);
    tokens = rotated;
  });

  const { sessionId } = await step('start session', () =>
    expect(201, 'POST', '/api/v1/sessions/start', { body: { gameType: 'cs2' } }));

  await step('connect the hub and join the session', async () => {
    hub = new signalR.HubConnectionBuilder()
      .withUrl(`${API}/hubs/tilt`, {
        accessTokenFactory: () => tokens.accessToken,
        transport: signalR.HttpTransportType.WebSockets,
      })
      .configureLogging(signalR.LogLevel.None)
      .build();
    for (const event of ['ReceiveSessionState', 'ReceiveTiltAlert', 'CooldownLockEngaged', 'CooldownLockReleased']) {
      hub.on(event, (payload) => pushes.push({ event, payload }));
    }
    await hub.start();
    await hub.invoke('JoinSession', sessionId);
    assert.equal((await pushed('ReceiveSessionState')).state, 'InMatch');
  });

  const logLoss = () => ({
    sessionId,
    clientMatchId: randomUUID(),
    matchOutcome: 'loss',
    performanceScore: 40,
    preMatchTiltLevel: 3,
    postMatchTiltLevel: 4,
  });

  const lock = await step('three bad losses engage the lock', async () => {
    for (let i = 0; i < 2; i += 1) {
      const logged = await expect(201, 'POST', '/api/v1/matches/log', { body: logLoss() });
      assert.equal(logged.tiltEvaluation.recommendedCooldown, null);
    }
    const third = await expect(201, 'POST', '/api/v1/matches/log', { body: logLoss() });
    assert.equal(third.tiltEvaluation.riskFlag, 'lockRequired');
    assert.equal(third.tiltEvaluation.recommendedCooldown.isMandatory, true);

    const engaged = await pushed('CooldownLockEngaged');
    assert.equal(engaged.cooldownId, third.tiltEvaluation.recommendedCooldown.cooldownId);
    assert.ok(
      engaged.durationSeconds <= MAX_TEST_COOLDOWN_SECONDS,
      `the cooldown is ${engaged.durationSeconds} s; start the API with TiltEngine__CooldownDurationOverrideSeconds=30`);
    return { ...engaged, engagedAt: Date.now() };
  });

  await step('the lock refuses new matches and ending the session (423)', async () => {
    const refused = await expect(423, 'POST', '/api/v1/matches/log', { body: logLoss() });
    assert.equal(refused.error.code, 'COOLDOWN_LOCK_ACTIVE');
    await expect(423, 'POST', '/api/v1/sessions/end', { body: { sessionId } });
    const active = await expect(200, 'GET', '/api/v1/sessions/active');
    assert.equal(active.activeCooldown.cooldownId, lock.cooldownId);
  });

  await step('confirming early is refused', () =>
    assert.rejects(hub.invoke('ConfirmCooldownCompliance', lock.cooldownId), /COOLDOWN_NOT_READY/));

  // Measured from when the push arrived, so a clock that differs from the server's does no harm.
  const untilUnlock = Date.parse(lock.unlockAtUtc) - Date.parse(lock.startedAtUtc);
  await step(`confirming at 80% releases the lock (waits ${Math.round(untilUnlock / 1000)} s)`, async () => {
    await sleep(Math.max(0, lock.engagedAt + untilUnlock + 500 - Date.now()));
    const released = await hub.invoke('ConfirmCooldownCompliance', lock.cooldownId);
    assert.deepEqual(released, { cooldownId: lock.cooldownId, complianceVerified: true });
    assert.equal((await pushed('CooldownLockReleased')).complianceVerified, true);
    assert.equal((await expect(200, 'GET', '/api/v1/sessions/active')).activeCooldown, null);
  });

  await step('end session returns its summary', async () => {
    const { summary } = await expect(200, 'POST', '/api/v1/sessions/end', { body: { sessionId } });
    assert.deepEqual(
      [summary.matchesPlayed, summary.losses, summary.cooldownsTriggered, summary.cooldownsComplied],
      [3, 3, 1, 1]);
    await expect(204, 'GET', '/api/v1/sessions/active');
  });

  await step('history lists the matches, newest first', async () => {
    const history = await expect(200, 'GET', '/api/v1/matches/history?page=1&pageSize=20');
    assert.equal(history.totalCount, 3);
    assert.equal(history.historyLimit, 10);
    assert.ok(history.items.every((item) => item.sessionId === sessionId));
    const times = history.items.map((item) => Date.parse(item.loggedAt));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
  });

  await step('logout revokes the refresh token', async () => {
    await expect(204, 'POST', '/api/v1/auth/logout');
    const refused = await expect(401, 'POST', '/api/v1/auth/refresh', {
      body: { refreshToken: tokens.refreshToken },
    });
    assert.equal(refused.error.code, 'TOKEN_EXPIRED');
  });
}

console.log(`TiltGuard smoke test against ${API}`);
try {
  await journey();
  console.log('PASSED');
} catch (error) {
  console.error(`\n${error.cause ? `${error.message}: ${error.cause.message}` : error.message}`);
  console.log('FAILED');
  process.exitCode = 1;
} finally {
  await hub?.stop();
}
