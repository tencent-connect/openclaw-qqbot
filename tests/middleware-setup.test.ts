/**
 * 中间件编排：宿主支持会话队列时不再加并发锁，低版本宿主继续用并发锁合并消息。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, it as test, vi } from 'vitest';

const { concurrencyGuard, getAdapters } = vi.hoisted(() => ({
  concurrencyGuard: vi.fn(),
  getAdapters: vi.fn(),
}));

vi.mock('@tencent-connect/qqbot-nodejs', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@tencent-connect/qqbot-nodejs')>();
  return {
    ...mod,
    concurrencyGuard: (opts: unknown) => {
      concurrencyGuard(opts);
      return mod.concurrencyGuard(opts as never);
    },
  };
});
vi.mock('../src/adapter/resolve.js', () => ({ getAdapters }));
vi.mock('../src/features/ref-index-store.js', () => ({ getPersistedRefIndexStore: () => ({}) }));
vi.mock('../src/features/history-store.js', () => ({
  getHistoryStore: () => ({}),
  historyGroupKey: () => 'group-key',
}));

import { isStopCommand, mergeBufferedContexts, processingDeadline, setupMiddlewares, usesHostQueue } from '../src/gateway/middleware-setup.js';

const ACCOUNT = { accountId: 'acc', config: {} } as never;
const accountWithTimeout = (ms: number): never => ({ accountId: 'acc', config: {}, processingTimeoutMs: ms }) as never;

function setup(account: unknown = ACCOUNT): { used: unknown[] } {
  const used: unknown[] = [];
  setupMiddlewares({ use: (mw: unknown) => used.push(mw) } as never, account as never, { getRuntime: () => ({}) });
  return { used };
}

function mountedDeadlines(used: unknown[]): Array<(ctx: unknown, next: () => Promise<void>) => Promise<void>> {
  return used.filter((mw): mw is (ctx: unknown, next: () => Promise<void>) => Promise<void> =>
    typeof mw === 'function' && mw.name === 'processingDeadline');
}

beforeEach(() => {
  concurrencyGuard.mockReset();
  getAdapters.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

console.log('\n=== queue ownership ===');

await test('the host owns the queue when it exposes dispatchReplyFromConfig', () => {
  assert.equal(usesHostQueue({ dispatchReplyFromConfig: async () => ({}) } as never), true);
  assert.equal(usesHostQueue({ dispatchReplyFromConfig: null } as never), false);
});

await test('no concurrency guard is mounted when the host owns the queue', () => {
  getAdapters.mockReturnValue({ dispatchReplyFromConfig: async () => ({}) });
  setup();
  assert.equal(concurrencyGuard.mock.calls.length, 0);
});

await test('the merge guard is kept for hosts without the queue entry point', () => {
  getAdapters.mockReturnValue({ dispatchReplyFromConfig: null });
  setup();
  assert.equal(concurrencyGuard.mock.calls.length, 1);
  const options = concurrencyGuard.mock.calls[0]?.[0] as { strategy: string; urgentPredicate: (ctx: unknown) => boolean };
  assert.equal(options.strategy, 'merge');
  assert.equal(options.urgentPredicate({ message: { content: '/stop' } }), true);
});

console.log('\n=== processing deadline ===');

const HOST_QUEUE = { dispatchReplyFromConfig: async () => ({}) };

await test('a per-request deadline is mounted on the host-queue path only when processingTimeoutMs is set', () => {
  getAdapters.mockReturnValue(HOST_QUEUE);
  assert.equal(mountedDeadlines(setup(accountWithTimeout(50_000)).used).length, 1);
  assert.equal(mountedDeadlines(setup(accountWithTimeout(0)).used).length, 0);
  assert.equal(mountedDeadlines(setup(ACCOUNT).used).length, 0);
  getAdapters.mockReturnValue({ dispatchReplyFromConfig: null });
  assert.equal(mountedDeadlines(setup(accountWithTimeout(50_000)).used).length, 0);
});

function deadlineCtx(): { ctx: { log: { warn: (message: string) => void }; message: { messageId: string } }; reasons: string[]; warnings: string[] } {
  const reasons: string[] = [];
  const warnings: string[] = [];
  const ctx = {
    message: { messageId: 'm1' },
    log: { warn: (message: string) => warnings.push(message) },
    abort(reason?: string) { reasons.push(reason ?? ''); },
  };
  return { ctx, reasons, warnings };
}

await test('the deadline aborts the request when processing runs past processingTimeoutMs', async () => {
  vi.useFakeTimers();
  const { ctx, reasons, warnings } = deadlineCtx();
  let finish: () => void = () => {};
  const running = processingDeadline(1_000)(
    ctx as never,
    () => new Promise<void>((resolve) => { finish = resolve; }),
  );
  await vi.advanceTimersByTimeAsync(999);
  assert.deepEqual(reasons, []);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(reasons, ['concurrency:processing-timeout']);
  assert.deepEqual(warnings, ['processing exceeded 1000ms, aborting msgId=m1']);
  finish();
  await running;
});

await test('the deadline is cleared once processing settles', async () => {
  vi.useFakeTimers();
  const { ctx, reasons } = deadlineCtx();
  await processingDeadline(1_000)(ctx as never, async () => {});
  await vi.advanceTimersByTimeAsync(5_000);
  assert.deepEqual(reasons, []);
});

await test('the deadline is cleared when processing throws', async () => {
  vi.useFakeTimers();
  const { ctx, reasons } = deadlineCtx();
  await assert.rejects(async () => processingDeadline(1_000)(ctx as never, async () => { throw new Error('boom'); }), /boom/);
  await vi.advanceTimersByTimeAsync(5_000);
  assert.deepEqual(reasons, []);
});

type TestCtx = {
  message: { id: string; content: string; attachments?: string[] };
  state: Record<string, unknown>;
};

function bufferedCtx(id: string, attachments?: string[]): TestCtx {
  const message: TestCtx['message'] = { id, content: `msg ${id}` };
  if (attachments) message.attachments = attachments;
  return { message, state: { assembledBody: { body: `msg ${id}` } } };
}

console.log('\n=== urgent predicate ===');

await test('only /stop on its own is urgent', () => {
  assert.equal(isStopCommand(bufferedCtx('a') as never), false);
  assert.equal(isStopCommand({ message: { content: ' /stop ' } } as never), true);
  assert.equal(isStopCommand({ message: { content: '/stop now' } } as never), false);
  assert.equal(isStopCommand({ message: {} } as never), false);
});

console.log('\n=== merge ===');

await test('a single buffered message is passed through untouched', () => {
  const ctx = bufferedCtx('a', ['a1']);
  const merged = mergeBufferedContexts([ctx] as never[]) as unknown as TestCtx;
  assert.equal(merged, ctx);
  assert.deepEqual(ctx.state, { assembledBody: { body: 'msg a' } });
});

await test('buffered messages are merged into the last one', () => {
  const first = bufferedCtx('a', ['a1']);
  const second = bufferedCtx('b');
  const last = bufferedCtx('c', ['c1', 'c2']);
  const merged = mergeBufferedContexts([first, second, last] as never[]) as unknown as TestCtx;
  assert.equal(merged, last);
  assert.deepEqual(merged.state, { mergedMessages: [first, second, last] });
  assert.deepEqual(merged.message.attachments, ['a1', 'c1', 'c2']);
  assert.deepEqual(first.state, { assembledBody: { body: 'msg a' } });
  assert.deepEqual(second.state, { assembledBody: { body: 'msg b' } });
});

await test('attachments are left alone when no buffered message carries any', () => {
  const merged = mergeBufferedContexts([bufferedCtx('a'), bufferedCtx('b')] as never[]) as unknown as TestCtx;
  assert.equal('attachments' in merged.message, false);
});
