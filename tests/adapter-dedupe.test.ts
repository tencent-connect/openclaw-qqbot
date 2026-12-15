/**
 * 适配层：探测宿主的入站去重能力。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test, vi } from 'vitest';

const host = vi.hoisted(() => ({
  createCalls: [] as unknown[],
  claim: vi.fn(),
}));

vi.mock('openclaw/plugin-sdk/persistent-dedupe', () => ({
  createChannelReplayGuard: (params: unknown) => {
    host.createCalls.push(params);
    return { claim: host.claim };
  },
}));

import { loadInboundDedupeGuard } from '../src/adapter/dedupe.js';

type AdapterModule = typeof import('../src/adapter/dedupe.js');

/** 在全新的模块注册表里加载适配层，用来模拟不提供该能力的宿主。 */
async function loadFresh(mock: () => object): Promise<AdapterModule> {
  vi.resetModules();
  vi.doMock('openclaw/plugin-sdk/persistent-dedupe', mock);
  return import('../src/adapter/dedupe.js');
}

console.log('\n=== host provides the capability ===');

await test('the guard is created with the plugin dedupe settings', async () => {
  const guard = await loadInboundDedupeGuard();
  assert.equal(typeof guard?.claim, 'function');
  assert.equal(host.createCalls.length, 1);
  const params = host.createCalls[0] as {
    dedupe: Record<string, unknown>;
    buildReplayKey: (event: unknown) => string;
  };
  assert.deepEqual(params.dedupe, {
    pluginId: 'openclaw-qqbot',
    namespacePrefix: 'qqbot.dedup',
    ttlMs: 24 * 60 * 60 * 1000,
    memoryMaxSize: 1_000,
    stateMaxEntries: 10_000,
  });
  assert.equal(params.buildReplayKey({ accountId: 'acc', messageId: 'm1' }), 'acc:m1');
});

await test('claim is delegated to the host guard', async () => {
  host.claim.mockResolvedValueOnce({ kind: 'duplicate' });
  const guard = await loadInboundDedupeGuard();
  const event = { accountId: 'acc', messageId: 'm1' };
  assert.deepEqual(await guard?.claim(event), { kind: 'duplicate' });
  assert.deepEqual(host.claim.mock.calls[0], [event]);
});

await test('the guard is loaded only once', async () => {
  const first = await loadInboundDedupeGuard();
  const second = await loadInboundDedupeGuard();
  assert.equal(second, first);
  assert.equal(host.createCalls.length, 1);
});

await test('concurrent first calls share one guard', async () => {
  const created: unknown[] = [];
  const mod = await loadFresh(() => ({
    createChannelReplayGuard: () => {
      const guard = { claim: vi.fn() };
      created.push(guard);
      return guard;
    },
  }));
  const [first, second] = await Promise.all([mod.loadInboundDedupeGuard(), mod.loadInboundDedupeGuard()]);
  assert.equal(second, first);
  assert.equal(created.length, 1);
});

console.log('\n=== host lacks the capability ===');

await test('a host without createChannelReplayGuard resolves to null', async () => {
  const mod = await loadFresh(() => ({}));
  assert.equal(await mod.loadInboundDedupeGuard(), null);
});

await test('a module that fails to load resolves to null', async () => {
  const mod = await loadFresh(() => { throw new Error('module not found'); });
  assert.equal(await mod.loadInboundDedupeGuard(), null);
});

await test('a host whose factory throws resolves to null', async () => {
  const mod = await loadFresh(() => ({
    createChannelReplayGuard: () => { throw new Error('state dir not writable'); },
  }));
  assert.equal(await mod.loadInboundDedupeGuard(), null);
});
