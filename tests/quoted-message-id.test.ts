/**
 * 引用消息的 ID 传给宿主
 *
 * 覆盖：
 *   - buildEnvelope：被引用消息的 ID 取引用索引里记录的消息 ID，未命中时取引用 key；isSelf 标记它是不是机器人自己发的
 *   - SDK 在消息自带引用内容时不带本地记录，这时按引用键再查一次
 *   - buildCtxPayload：supplemental.quote 描述被引用的消息，回复锚点仍是当前消息
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { it } from 'vitest';
import type { ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import { buildEnvelope } from '../src/dispatch/envelope-builder.js';
import { buildCtxPayload } from '../src/dispatch/ctx-builder.js';
import { getPersistedRefIndexStore } from '../src/features/ref-index-store.js';

const CURRENT_MESSAGE_ID = 'ROBOT1.0_.current-msg.current-seq';
const QUOTED_MESSAGE_ID = 'ROBOT1.0_.quoted-msg.quoted-seq';
const QUOTE_REF_KEY = 'ROBOT1.0_.quoted-msg.quoted-seq';

function makeMsg() {
  return {
    messageId: CURRENT_MESSAGE_ID,
    senderId: 'sender-1',
    senderName: 'Alice',
    content: '这张图是什么',
    attachments: [],
    replyTarget: { scope: 'c2c', targetId: 'sender-1' },
  } as never;
}

function makeCtx(quote: ResolvedQuote) {
  return { state: { quote } } as never;
}

const account = { accountId: 'acc-1' } as never;

// ── buildEnvelope ─────────────────────────────────────────

it('引用索引命中时，被引用消息的 ID 取索引里记录的消息 ID', () => {
  const quote: ResolvedQuote = {
    refKey: 'REFIDX_1',
    source: 'store',
    entry: { messageId: QUOTED_MESSAGE_ID, senderId: 'sender-2', content: '你好', timestamp: '0' },
    text: '你好',
  };

  const envelope = buildEnvelope(makeCtx(quote), makeMsg(), account);

  assert.equal(envelope.quote?.id, QUOTED_MESSAGE_ID);
  assert.equal(envelope.quote?.senderId, 'sender-2');
  assert.equal(envelope.quote?.isSelf, false);
  assert.equal(envelope.messageId, CURRENT_MESSAGE_ID);
});

it('被引用的消息是机器人自己发的时，quote 标记 isSelf', () => {
  const quote: ResolvedQuote = {
    refKey: 'REFIDX_1',
    source: 'store',
    entry: { messageId: QUOTED_MESSAGE_ID, senderId: 'app-1', content: '你好', timestamp: '0', isBot: true },
    text: '你好',
  };

  const envelope = buildEnvelope(makeCtx(quote), makeMsg(), account);

  assert.equal(envelope.quote?.isSelf, true);
});

it('SDK 在消息自带引用内容时不带本地记录，这时按引用键查到记录', () => {
  getPersistedRefIndexStore('acc-1').set('REFIDX_1', {
    messageId: QUOTED_MESSAGE_ID,
    senderId: 'app-1',
    content: '你好',
    timestamp: '0',
    isBot: true,
  });
  const quote: ResolvedQuote = {
    refKey: 'REFIDX_1',
    source: 'msg_elements',
    rawContent: '你好',
    text: '你好',
    attachments: [],
  };

  const envelope = buildEnvelope(makeCtx(quote), makeMsg(), account);

  assert.equal(envelope.quote?.id, QUOTED_MESSAGE_ID);
  assert.equal(envelope.quote?.senderId, 'app-1');
  assert.equal(envelope.quote?.isSelf, true);
});

it('引用索引未命中时，被引用消息的 ID 取引用事件携带的引用 key', () => {
  const quote: ResolvedQuote = {
    refKey: QUOTE_REF_KEY,
    source: 'msg_elements',
    rawContent: '你好',
    text: '你好',
    attachments: [],
  };

  const envelope = buildEnvelope(makeCtx(quote), makeMsg(), account);

  assert.equal(envelope.quote?.id, QUOTE_REF_KEY);
});

it('没有引用消息时不带 quote', () => {
  assert.equal(buildEnvelope({ state: {} } as never, makeMsg(), account).quote, undefined);
});

// ── buildCtxPayload ───────────────────────────────────────

it('supplemental.quote 描述被引用的消息，回复锚点和消息 ID 仍是当前消息', () => {
  const quote: ResolvedQuote = {
    refKey: QUOTE_REF_KEY,
    source: 'msg_elements',
    rawContent: '你好',
    text: '你好',
    attachments: [],
  };
  const ctx = { state: { quote } };
  const envelope = buildEnvelope(ctx as never, makeMsg(), account);
  let captured: Record<string, any> | undefined;
  const adapters = {
    buildInboundContext: (p: Record<string, any>) => {
      captured = p;
      return p;
    },
  };

  buildCtxPayload({
    assembled: { webBody: '这张图是什么', agentBody: '这张图是什么', rawBody: '这张图是什么' },
    envelope,
    route: { sessionKey: 's', accountId: 'acc-1' },
    msg: makeMsg(),
    ctx,
    adapters,
  } as never);

  assert.equal(captured?.messageId, CURRENT_MESSAGE_ID);
  assert.equal(captured?.reply.replyToId, CURRENT_MESSAGE_ID);
  assert.deepEqual(captured?.supplemental.quote, {
    id: QUOTE_REF_KEY,
    body: '你好',
    sender: '',
    isQuote: true,
    isSelf: false,
  });
});

it('没有引用消息时不向宿主传 quote', () => {
  let captured: Record<string, any> | undefined;
  const adapters = {
    buildInboundContext: (p: Record<string, any>) => {
      captured = p;
      return p;
    },
  };
  const ctx = { state: {} };

  buildCtxPayload({
    assembled: { webBody: '你好', agentBody: '你好', rawBody: '你好' },
    envelope: buildEnvelope(ctx as never, makeMsg(), account),
    route: { sessionKey: 's', accountId: 'acc-1' },
    msg: makeMsg(),
    ctx,
    adapters,
  } as never);

  assert.equal(captured?.supplemental.quote, undefined);
});
