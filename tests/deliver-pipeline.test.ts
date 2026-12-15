/**
 * 出站 Deliver Pipeline：向宿主如实报告回复是否送达。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test, vi } from 'vitest';
import type { SendResult } from '../src/outbound/outbound-service.js';
import type { DeliverContext } from '../src/outbound/deliver-pipeline.js';
import { deliverReply } from '../src/outbound/deliver-pipeline.js';
import { DeliverDebouncer } from '../src/outbound/debounce.js';

vi.mock('../src/outbound/media-send.js', () => ({ sendMedia: vi.fn() }));

const { sendMedia } = await import('../src/outbound/media-send.js');
const sendMediaMock = vi.mocked(sendMedia);

function createContext(overrides: Partial<DeliverContext> = {}): DeliverContext {
  return {
    qualifiedTarget: 'c2c:user-1',
    accountId: 'acc',
    replyToId: 'msg-1',
    chatScope: 'direct',
    sendText: async () => ({}),
    sendMedia: async () => ({}),
    ...overrides,
  } as DeliverContext;
}

console.log('\n=== pure text ===');

await test('text delivery reports visibleReplySent=true on success', async () => {
  const ctx = createContext({ sendText: async (): Promise<SendResult> => ({ messageId: 'm1' }) });
  assert.deepEqual(await deliverReply({ text: 'hello' }, undefined, ctx), { visibleReplySent: true });
});

await test('text delivery reports visibleReplySent=false when the send fails', async () => {
  const ctx = createContext({ sendText: async (): Promise<SendResult> => ({ error: 'http 400' }) });
  assert.deepEqual(await deliverReply({ text: 'hello' }, undefined, ctx), { visibleReplySent: false });
});

await test('an empty payload reports nothing to send', async () => {
  assert.equal(await deliverReply({ text: '  ' }, undefined, createContext()), undefined);
});

console.log('\n=== media ===');

test.beforeEach(() => {
  sendMediaMock.mockReset();
});

await test('media delivery reports visibleReplySent=true when at least one item is sent', async () => {
  sendMediaMock.mockResolvedValueOnce({ messageId: 'a' });
  const ctx = createContext({ sendText: async (): Promise<SendResult> => ({ messageId: 't' }) });
  assert.deepEqual(await deliverReply({ text: 'see', mediaUrl: 'https://cdn/a.png' }, undefined, ctx), { visibleReplySent: true });
});

await test('media delivery reports visibleReplySent=false when media and the failure notice both fail', async () => {
  sendMediaMock.mockResolvedValue({ error: 'upload failed' });
  const ctx = createContext({ sendText: async (): Promise<SendResult> => ({ error: 'http 400' }) });
  assert.deepEqual(await deliverReply({ mediaUrl: 'https://cdn/a.png' }, undefined, ctx), { visibleReplySent: false });
});

await test('a sent failure notice counts as visible', async () => {
  sendMediaMock.mockResolvedValue({ error: 'upload failed' });
  const ctx = createContext({ sendText: async (): Promise<SendResult> => ({ messageId: 'n' }) });
  assert.deepEqual(await deliverReply({ mediaUrl: 'https://cdn/a.png' }, undefined, ctx), { visibleReplySent: true });
});

console.log('\n=== debounce ===');

await test('the first queued text resolves with the result of the merged send', async () => {
  vi.useFakeTimers();
  try {
    const debouncer = new DeliverDebouncer(undefined, async (): Promise<SendResult> => ({ error: 'http 400' }));
    const pending = debouncer.enqueue('c2c:user-1', 'first');
    await vi.advanceTimersByTimeAsync(2000);
    assert.deepEqual(await pending, { error: 'http 400' });
  } finally {
    vi.useRealTimers();
  }
});

await test('later texts in the window resolve with the same merged send result', async () => {
  vi.useFakeTimers();
  try {
    const sent: string[] = [];
    const debouncer = new DeliverDebouncer(undefined, async (_targetId: string, mergedText: string) => {
      sent.push(mergedText);
      return { error: 'http 400' };
    });
    const first = debouncer.enqueue('c2c:user-1', 'first');
    const second = debouncer.enqueue('c2c:user-1', 'second');
    await vi.advanceTimersByTimeAsync(2000);
    assert.deepEqual(await first, { error: 'http 400' });
    assert.deepEqual(await second, { error: 'http 400' });
    assert.deepEqual(sent, ['first\n\n---\n\nsecond']);
  } finally {
    vi.useRealTimers();
  }
});

await test('debounced text delivery reports the merged send result', async () => {
  vi.useFakeTimers();
  try {
    const ctx = createContext({
      sendText: async (): Promise<SendResult> => ({ messageId: 'm2' }),
      debouncer: new DeliverDebouncer(undefined, async (): Promise<SendResult> => ({ messageId: 'm2' })),
    });
    const pending = deliverReply({ text: 'hello' }, undefined, ctx);
    await vi.advanceTimersByTimeAsync(2000);
    assert.deepEqual(await pending, { visibleReplySent: true });
  } finally {
    vi.useRealTimers();
  }
});

await test('a merged send that throws resolves the whole batch with the error', async () => {
  vi.useFakeTimers();
  try {
    const debouncer = new DeliverDebouncer(undefined, async (): Promise<SendResult> => {
      throw Object.assign(new Error('socket hang up'), { httpStatus: 502 });
    });
    const first = debouncer.enqueue('c2c:user-1', 'first');
    const second = debouncer.enqueue('c2c:user-1', 'second');
    await vi.advanceTimersByTimeAsync(2000);
    assert.deepEqual(await first, { error: 'socket hang up', httpStatus: 502 });
    assert.deepEqual(await second, { error: 'socket hang up', httpStatus: 502 });
  } finally {
    vi.useRealTimers();
  }
});

await test('a reply whose merged send threw is reported as not visible', async () => {
  vi.useFakeTimers();
  try {
    const ctx = createContext({
      debouncer: new DeliverDebouncer(undefined, async (): Promise<SendResult> => {
        throw new Error('socket hang up');
      }),
    });
    const pending = deliverReply({ text: 'hello' }, undefined, ctx);
    await vi.advanceTimersByTimeAsync(2000);
    assert.deepEqual(await pending, { visibleReplySent: false });
  } finally {
    vi.useRealTimers();
  }
});
