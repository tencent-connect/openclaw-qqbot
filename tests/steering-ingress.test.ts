/** Run: npm run test:steering */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Middleware, MiddlewareContext, QQBot } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import { resolveRuntimeAdapters } from '../src/adapter/resolve.js';
import { processingTimeout } from '../src/middleware/processing-timeout.js';
import { getPersistedRefIndexStore } from '../src/features/ref-index-store.js';
import type { ResolvedQQBotAccount } from '../src/types.js';
import type { PluginLogger } from '../src/utils/plugin-logger.js';

const log = { info() {}, debug() {}, warn() {}, error() {} };
/** Hold a synthetic Agent turn open until the test releases it. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
/** Create an abortable SDK request without a live QQ connection. */
function context(bot: QQBot, id: string, content: string, senderId = 'trusted'): MiddlewareContext {
  const controller = new AbortController();
  let stopped = false;
  let stopReason: string | undefined;
  const replyTarget = { scope: 'c2c' as const, targetId: 'target', msgId: id };
  return {
    bot, log, replyTarget, state: {}, signal: controller.signal, receivedAt: Date.now(),
    message: { rawEventType: 'C2C_MESSAGE_CREATE', kind: 'c2c', senderId,
      messageId: id, content, timestamp: new Date().toISOString(), replyTarget },
    get stopped() { return stopped; },
    get stopReason() { return stopReason; },
    get aborted() { return controller.signal.aborted; },
    stop(reason) { stopped = true; stopReason = reason; },
    abort(reason) { controller.abort(reason); this.stop(reason); },
  };
}
/** Run registered SDK middleware, including its production message listener. */
async function run(chain: Middleware[], ctx: MiddlewareContext, index = 0): Promise<void> {
  if (!ctx.stopped && chain[index]) {
    await chain[index](ctx, () => run(chain, ctx, index + 1));
  }
}

test('gateway message handler reaches OpenClaw dispatch while the first turn is active', async t => {
  const temporaryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-steering-'));
  t.mock.method(os, 'homedir', () => temporaryHome);
  syncBuiltinESMExports();
  try {
    // Keep this integration test off the user's ref-index file and the network.
    t.mock.method(getPersistedRefIndexStore('steering-test'), 'set', () => {});
    for (const content of ['ordinary guidance', '/steer summarize now', '/stop']) {
      await t.test(content, async () => {
        const account = {
          accountId: 'steering-test', appId: 'test-app', clientSecret: 'test-secret',
          secretSource: 'config',
          enabled: true, markdownSupport: true, userAgentSuffix: '', processingTimeoutMs: 0,
          config: { dmPolicy: 'allowlist', allowFrom: ['trusted'], streaming: { mode: 'off' } },
        } as ResolvedQQBotAccount;
        const entered = deferred();
        const release = deferred();
        const trace: string[] = [];
        const inboundTrace: string[] = [];
        const errors: string[] = [];
        let firstActive = false;
        const logger: PluginLogger = {
          ...log,
          error(message) { errors.push(message); },
          child() { return logger; },
        };
        const runtime = {
          config: { current: () => ({ messages: { queue: { mode: 'steer' } } }) },
          channel: {
            routing: {
              resolveAgentRoute: () => ({ accountId: account.accountId, sessionKey: 'shared-session' }),
            },
            inbound: {
              /** Supply the core context while exercising the real QQ payload builder. */
              buildContext(params: any) {
                return { SessionKey: params.route.routeSessionKey, MessageSid: params.messageId };
              },
              /** Observe actual dispatchToOpenClaw admission and invoke its dispatch closure. */
              async run(params: any) {
                const input = await params.adapter.ingest(params.raw);
                inboundTrace.push(input.id);
                const turn = await params.adapter.resolveTurn(input);
                assert.equal(turn.routeSessionKey, 'shared-session');
                return turn.runDispatch();
              },
            },
            reply: {
              /** Model the buffered wrapper's public callback contract. */
              async dispatchReplyWithBufferedBlockDispatcher(params: any) {
                assert.equal(typeof params.dispatchReplyFromConfig, 'function');
                return params.dispatchReplyFromConfig(params);
              },
              /** Spy at the core reply boundary and keep A active until B arrives. */
              async dispatchReplyFromConfig(params: any) {
                const id = params.replyOptions.runId;
                assert.equal(params.ctx.MessageSid, id);
                assert.equal(params.ctx.SessionKey, 'shared-session');
                trace.push(id);
                if (id === 'A') {
                  firstActive = true;
                  entered.resolve();
                  try { await release.promise; } finally { firstActive = false; }
                } else {
                  assert.equal(firstActive, true, 'B must reach core dispatch before A ends');
                }
              },
            },
          },
        };
        const gateway = new QQBotGateway(account, runtime as any, logger);
        const bot = gateway.bot;
        const listeners: Array<(ctx: MiddlewareContext, msg: MiddlewareContext['message']) => Promise<void>> = [];
        t.mock.method(bot, 'on', (event: string, listener: any) => {
          if (event === 'message') listeners.push(listener);
          return bot;
        });
        t.mock.method(bot, 'start', async () => {});
        t.mock.method(bot, 'sendTyping', async () => {});
        t.mock.method(bot, 'sendText', async () => { throw new Error('Unexpected send'); });
        await gateway.start();
        assert.equal(listeners.length, 1, 'use the message listener registered by gateway.start');
        const chain: Middleware[] = [...bot.getMiddlewares(), ctx => listeners[0](ctx, ctx.message)];
        const first = run(chain, context(bot, 'A', 'long task'));
        await Promise.race([entered.promise, first.then(() => {
          throw new Error(`A returned before core dispatch: ${errors.join('; ')}`);
        })]);
        const second = run(chain, context(bot, 'B', content));
        await nextTick();
        try {
          assert.deepEqual(trace, ['A', 'B']);
          assert.deepEqual(inboundTrace, ['A', 'B']);
          assert.equal(firstActive, true);
        } finally {
          release.resolve();
          await Promise.all([first, second]);
        }
        const denied = context(bot, 'denied', 'must stay blocked', 'stranger');
        await run(chain, denied);
        assert.equal(denied.stopReason, 'access:not_allowlisted');
        await run(chain, context(bot, 'B', content));
        assert.deepEqual(trace, ['A', 'B'], 'authentication and deduplication remain active');
        assert.deepEqual(inboundTrace, ['A', 'B'], 'rejected input must not reach inbound.run');
        assert.deepEqual(errors, [], 'the production handler must not swallow dispatch errors');
      });
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(temporaryHome, { recursive: true, force: true });
  }
});

test('buffered replies invoke the bound public queue-aware dispatcher', async () => {
  const options = { ctx: { body: 'steer' }, cfg: {}, dispatcherOptions: {}, replyOptions: {} };
  const owner = {
    marker: 'reply-owner',
    async dispatchReplyFromConfig(params: unknown) {
      assert.equal(this.marker, 'reply-owner');
      return params;
    },
    async dispatchReplyWithBufferedBlockDispatcher(params: any) {
      assert.equal(this.marker, 'reply-owner');
      assert.equal(params.ctx, options.ctx);
      assert.equal(params.dispatcherOptions, options.dispatcherOptions);
      assert.equal(params.replyOptions, options.replyOptions);
      return params.dispatchReplyFromConfig(params.ctx);
    },
  };
  const adapters = resolveRuntimeAdapters({ channel: { reply: owner } } as any);
  assert.equal(await adapters.dispatchReply!(options), options.ctx);
});

test('older runtimes keep buffered dispatch without an unavailable callback', async () => {
  const options = { ctx: { body: 'legacy' } };
  const adapters = resolveRuntimeAdapters({ channel: { reply: {
    async dispatchReplyWithBufferedBlockDispatcher(params: any) {
      assert(!Object.hasOwn(params, 'dispatchReplyFromConfig'));
      return params.ctx;
    },
  } } } as any);
  assert.equal(await adapters.dispatchReply!(options), options.ctx);
  assert.equal(resolveRuntimeAdapters({} as any).dispatchReply, null);
});

test('processing timeout cancels only its own active request', async () => {
  const first = context({} as QQBot, 'timed', 'task');
  const second = context({} as QQBot, 'untimed', 'guidance');
  const release = deferred();
  const waiting = processingTimeout(0)(second, () => release.promise);
  try {
    await processingTimeout(5)(first, () => delay(20));
    assert.equal(first.signal.reason, 'concurrency:processing-timeout');
    assert.equal(second.signal.aborted, false);
  } finally {
    release.resolve();
    await waiting;
  }
});

test('completed and failed handlers clear their processing timeout', async () => {
  for (const fail of [false, true]) {
    const ctx = context({} as QQBot, 'finished', 'task');
    const result = processingTimeout(5)(ctx, async () => { if (fail) throw new Error('downstream'); });
    if (fail) await assert.rejects(() => Promise.resolve(result), /downstream/);
    else await result;
    await delay(20);
    assert.equal(ctx.signal.aborted, false);
  }
});
