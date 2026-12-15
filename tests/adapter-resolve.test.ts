/**
 * 运行时适配层：探测宿主的会话队列入口。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { resolveRuntimeAdapters } from '../src/adapter/resolve.js';

console.log('\n=== channel.reply.dispatchReplyFromConfig ===');

await test('a host that exposes dispatchReplyFromConfig is detected', async () => {
  const dispatchReplyFromConfig = async (params: unknown) => ({ status: 'ready', params });
  const adapters = resolveRuntimeAdapters({
    version: '2026.12.10',
    channel: { reply: { dispatchReplyFromConfig } },
  } as never);
  assert.equal(typeof adapters.dispatchReplyFromConfig, 'function');
  assert.deepEqual(await adapters.dispatchReplyFromConfig?.({ sessionKey: 's1' }), {
    status: 'ready',
    params: { sessionKey: 's1' },
  });
});

await test('a host without dispatchReplyFromConfig resolves it to null', () => {
  const adapters = resolveRuntimeAdapters({ version: '2026.10.9', channel: { reply: {} } } as never);
  assert.equal(adapters.dispatchReplyFromConfig, null);
});
