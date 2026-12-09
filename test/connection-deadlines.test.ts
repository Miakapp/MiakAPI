import { describe, expect, test } from 'bun:test';
import type { AccessTokenRequest, CoordinatorLogRecord } from '../src/api.js';
import {
  ACCESS_TOKEN_TIMEOUT_MS,
  REAUTH_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  createCoordinatorWithRuntime,
} from '../src/coordinator.js';
import { Opcode } from '../src/protocol/codec.js';
import { FakeRelay } from './fakes/relay.js';
import { FakeRuntime, flushMicrotasks } from './fakes/runtime.js';
import { configuration } from './helpers.js';

function harness(options: { hangFirstToken?: boolean; autoWelcome?: boolean } = {}) {
  const relay = new FakeRelay({ autoWelcome: options.autoWelcome ?? true });
  const runtime = new FakeRuntime(relay);
  const requests: AccessTokenRequest[] = [];
  const logs: CoordinatorLogRecord[] = [];
  const coordinator = createCoordinatorWithRuntime({
    name: 'test-coordinator',
    logger: { write: (record) => logs.push(record) },
    accessTokenProvider: {
      getAccessToken(request: AccessTokenRequest) {
        requests.push(request);
        // The first exchange is a request the network dropped: it never answers.
        if (options.hangFirstToken === true && requests.length === 1) return new Promise(() => undefined);
        return Promise.resolve({
          relayUrl: 'wss://relay.test/miakapp/ws',
          token: `token-${request.reason}`,
          expiresAtMs: runtime.now() + 1_000_000,
        });
      },
    },
  }, runtime);
  coordinator.configure(configuration());
  return { coordinator, relay, runtime, requests, logs };
}

describe('connection deadlines', () => {
  test('gives up on an access-token exchange that never answers, logs it, and retries', async () => {
    const h = harness({ hangFirstToken: true });
    const started = h.coordinator.start();
    await flushMicrotasks();
    expect(h.requests).toHaveLength(1);
    expect(h.relay.connections).toHaveLength(0);

    // floor(0.999 * (1000 + 1)) === 999: the retry waits, so the failure is observable.
    h.runtime.queueRandom(0.999);
    await h.runtime.advanceBy(ACCESS_TOKEN_TIMEOUT_MS);
    expect(h.requests[0]?.signal.aborted).toBe(true);
    expect(h.coordinator.status).toBe('reconnecting');
    const failure = h.logs.find((record) => record.event === 'connection_failed');
    expect(failure?.level).toBe('warn');
    expect(failure?.message).toBe('Access-token exchange timed out');
    expect(failure?.retryInMs).toBe(999);

    await h.runtime.advanceBy(1_000);
    expect(h.requests.map((request) => request.reason)).toEqual(['initial', 'reconnect']);
    const connection = await h.relay.connectionAt(0);
    await connection.nextClientFrame(Opcode.Hello);
    await connection.acknowledgeDeclarations();
    await started;
    expect(h.coordinator.status).toBe('ready');
    await h.coordinator.stop();
  });

  test('closes a relay socket that never says WELCOME and connects again', async () => {
    const h = harness({ autoWelcome: false });
    const started = h.coordinator.start();
    const silent = await h.relay.connectionAt(0);
    await silent.nextClientFrame(Opcode.Hello);

    h.runtime.queueRandom(0.999);
    await h.runtime.advanceBy(RELAY_CONNECT_TIMEOUT_MS);
    expect(h.coordinator.status).toBe('reconnecting');
    expect(h.logs.find((record) => record.event === 'connection_failed')?.message)
      .toBe('Relay connection timed out');
    expect(h.relay.socketHighWater).toBe(1);

    await h.runtime.advanceBy(1_000);
    const second = await h.relay.connectionAt(1);
    await second.nextClientFrame(Opcode.Hello);
    second.sendWelcome();
    await second.acknowledgeDeclarations();
    await started;
    expect(h.coordinator.status).toBe('ready');
    await h.coordinator.stop();
  });

  test('drops a session whose relay never confirms reauthentication', async () => {
    const h = harness();
    const started = h.coordinator.start();
    const connection = await h.relay.connectionAt(0);
    await connection.nextClientFrame(Opcode.Hello);
    await connection.acknowledgeDeclarations();
    await started;
    await h.runtime.advanceBy(970_000);
    await connection.nextClientFrame(Opcode.Reauth);

    h.runtime.queueRandom(0.999);
    await h.runtime.advanceBy(REAUTH_TIMEOUT_MS);
    expect(h.coordinator.status).toBe('reconnecting');
    expect(h.logs.find((record) => record.event === 'connection_failed')?.message)
      .toBe('Relay did not confirm reauthentication in time');
    await h.coordinator.stop();
  });
});
