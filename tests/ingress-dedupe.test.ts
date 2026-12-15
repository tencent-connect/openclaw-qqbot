/**
 * 入站持久去重：同一条消息重复到达（平台重推、重启后重放）只处理一次；去重不可用时放行。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { beforeEach, it as test, vi } from 'vitest';

const store = vi.hoisted(() => ({
  processed: new Set<string>(),
  inflight: new Set<string>(),
  calls: [] as string[],
  unavailable: false,
}));

vi.mock('openclaw/plugin-sdk/persistent-dedupe', () => ({
  createChannelReplayGuard: () => ({
    async claim(event: { accountId: string; messageId: string }) {
      if (store.unavailable) throw new Error('state store unavailable');
      const key = `${event.accountId}:${event.messageId}`;
      store.calls.push(key);
      if (store.processed.has(key)) return { kind: 'duplicate' };
      if (store.inflight.has(key)) return { kind: 'inflight', pending: Promise.resolve(true) };
      store.inflight.add(key);
      return {
        kind: 'claimed',
        handle: {
          async commit() {
            store.inflight.delete(key);
            store.processed.add(key);
            return true;
          },
          release() {
            store.inflight.delete(key);
          },
        },
      };
    },
  }),
}));

const { dispatchToOpenClaw, noteInboundMessage } = vi.hoisted(() => ({
  dispatchToOpenClaw: vi.fn(async () => undefined),
  noteInboundMessage: vi.fn(),
}));
vi.mock('../src/outbound/passive-msgid.js', () => ({ noteInboundMessage }));
vi.mock('../src/dispatch/index.js', () => ({ dispatchToOpenClaw }));
vi.mock('../src/features/proactive.js', () => ({ recordKnownUser: vi.fn() }));
vi.mock('../src/adapter/resolve.js', () => ({ getAdapters: () => ({}) }));
vi.mock('../src/features/approval-handler.js', () => ({ getApprovalHandler: () => ({}) }));
vi.mock('../src/auth/admin-allowlist.js', () => ({ isPolicyAdmin: () => false, resolveOwnerAdminEntriesFromRuntime: () => [] }));
vi.mock('../src/config.js', () => ({
  resolveGroupConfigFromAccount: () => ({}),
  resolveGroupPolicy: () => ({}),
  resolveMentionPatterns: () => [],
}));
vi.mock('../src/bot-instance.js', () => ({ getOpenClawVersion: () => '2026.12.10' }));

import { runOncePerMessage } from '../src/gateway/ingress-dedupe.js';
import { handleMessage } from '../src/gateway/event-handlers.js';

const EVENT = { accountId: 'acc', messageId: 'm1' };

beforeEach(() => {
  store.processed.clear();
  store.inflight.clear();
  store.calls.length = 0;
  store.unavailable = false;
  dispatchToOpenClaw.mockClear();
  noteInboundMessage.mockClear();
});

console.log('\n=== duplicate delivery ===');

await test('a message is processed once no matter how many times it arrives', async () => {
  let runs = 0;
  const process = async () => { runs += 1; };
  await runOncePerMessage(EVENT, process);
  await runOncePerMessage(EVENT, process);
  assert.equal(runs, 1);
  assert.deepEqual(store.calls, ['acc:m1', 'acc:m1']);
});

await test('the same message id under another account is a different message', async () => {
  let runs = 0;
  const process = async () => { runs += 1; };
  await runOncePerMessage(EVENT, process);
  await runOncePerMessage({ accountId: 'acc-2', messageId: 'm1' }, process);
  assert.equal(runs, 2);
});

await test('a failed run releases the message so it can be retried', async () => {
  let runs = 0;
  await runOncePerMessage(EVENT, async () => {
    runs += 1;
    throw new Error('dispatch failed');
  }).catch(() => undefined);
  await runOncePerMessage(EVENT, async () => { runs += 1; });
  assert.equal(runs, 2);
});

console.log('\n=== fail open ===');

await test('a message without an id is processed without consulting the store', async () => {
  let runs = 0;
  await runOncePerMessage({ accountId: 'acc', messageId: '' }, async () => { runs += 1; });
  assert.equal(runs, 1);
  assert.deepEqual(store.calls, []);
});

await test('an unavailable store never blocks a message', async () => {
  store.unavailable = true;
  let runs = 0;
  await runOncePerMessage(EVENT, async () => { runs += 1; });
  await runOncePerMessage(EVENT, async () => { runs += 1; });
  assert.equal(runs, 2);
});

await test('a message is processed when the host provides no dedupe capability', async () => {
  vi.resetModules();
  vi.doMock('openclaw/plugin-sdk/persistent-dedupe', () => ({}));
  const fresh = await import('../src/gateway/ingress-dedupe.js');
  let runs = 0;
  const process = async () => { runs += 1; };
  assert.equal(await fresh.runOncePerMessage(EVENT, process), true);
  assert.equal(await fresh.runOncePerMessage(EVENT, process), true);
  assert.equal(runs, 2);
  assert.deepEqual(store.calls, []);
});

console.log('\n=== wiring ===');

await test('handleMessage dispatches a redelivered message only once', async () => {
  const ctx = { state: {}, message: {} } as never;
  const msg = { messageId: 'm1', content: 'hi', senderId: 'u1', replyTarget: { scope: 'c2c', targetId: 'u1' } } as never;
  const account = { accountId: 'acc' } as never;
  await handleMessage(ctx, msg, account, {} as never, quietLog() as never);
  await handleMessage(ctx, msg, account, {} as never, quietLog() as never);
  assert.equal(dispatchToOpenClaw.mock.calls.length, 1);
});

await test('the inbound message is recorded for passive replies', async () => {
  const msg = {
    messageId: 'm1',
    content: 'hi',
    senderId: 'u1',
    timestamp: '2026-12-15T10:00:00+08:00',
    replyTarget: { scope: 'c2c', targetId: 'u1' },
  } as never;
  await handleMessage({ state: {}, message: {} } as never, msg, { accountId: 'acc' } as never, {} as never, quietLog() as never);
  assert.deepEqual(noteInboundMessage.mock.calls, [['acc', 'm1', '2026-12-15T10:00:00+08:00', 'c2c', 'u1']]);
});

function quietLog(): Record<string, unknown> {
  const log: Record<string, unknown> = {};
  for (const level of ['debug', 'info', 'warn', 'error']) log[level] = () => undefined;
  log.child = () => log;
  return log;
}
