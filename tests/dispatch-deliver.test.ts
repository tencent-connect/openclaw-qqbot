/**
 * 出站车道：kind=block / tool / final 与 native-stream 的文本归属与草稿对账。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import type { DeliverContext, DeliverPayload } from '../src/outbound/deliver-pipeline.js';
import type { PluginLogger } from '../src/utils/plugin-logger.js';
import { formatLogTextPreview } from '../src/utils/log-text-preview.js';
import type { StreamSettlement } from '../src/outbound/streaming-controller.js';
import {
  deliverDispatchPayload,
  filterDeliveredMedia,
  type DispatchDeliverState,
  type StreamTextOwner,
} from '../src/dispatch/dispatch-deliver.js';
import { it as test } from 'vitest';

function createLogSpy(): { log: PluginLogger; lines: string[] } {
  const lines: string[] = [];
  const sink: PluginLogger = {
    debug(msg) { lines.push(`debug ${msg}`); },
    info(msg) { lines.push(`info ${msg}`); },
    warn(msg) { lines.push(`warn ${msg}`); },
    error(msg) { lines.push(`error ${msg}`); },
    child() { return sink; },
  };
  return { log: sink, lines };
}

function createStreamOwner(overrides: Partial<StreamTextOwner> = {}): StreamTextOwner & {
  absorbed: string[];
  settled: string[];
  noted: string[];
} {
  const owner = {
    absorbed: [] as string[],
    settled: [] as string[],
    noted: [] as string[],
    async absorbBlock(text: string) {
      owner.absorbed.push(text);
      return false;
    },
    async settle(finalText: string): Promise<StreamSettlement> {
      owner.settled.push(finalText);
      return { kind: 'static', text: finalText };
    },
    noteShownText(text: string) {
      owner.noted.push(text);
    },
    ...overrides,
  };
  return owner;
}

function createState(overrides: Partial<DispatchDeliverState> = {}): {
  state: DispatchDeliverState;
  replies: Array<{ payload: DeliverPayload; kind?: string }>;
  media: string[];
  logLines: string[];
} {
  const replies: Array<{ payload: DeliverPayload; kind?: string }> = [];
  const media: string[] = [];
  const { log, lines } = createLogSpy();
  const ctx = {
    qualifiedTarget: 'c2c:user-1',
    accountId: 'acc',
    replyToId: 'msg-1',
    sendText: async () => ({}),
    sendMedia: async (_to: string, source: string) => {
      media.push(source);
      return {};
    },
  } as DeliverContext;
  const state: DispatchDeliverState = {
    ctx,
    streamingController: null,
    deliveredMediaUrls: new Set(),
    deliveredTexts: new Set(),
    log,
    deliverReply: async (payload, info) => {
      replies.push({ payload, kind: info?.kind });
    },
    ...overrides,
  };
  if (!state.ctx) state.ctx = ctx;
  if (!state.ctx.sendMedia) {
    state.ctx.sendMedia = async (_to, source) => {
      media.push(source);
      return {};
    };
  }
  return { state, replies, media, logLines: lines };
}

console.log('\n=== static-blocks ===');

await test('kind=block first-round commentary is sent immediately', async () => {
  const { state, replies, media, logLines } = createState();
  await deliverDispatchPayload(
    { text: 'Let me check that for you.' },
    { kind: 'block' },
    state,
  );
  assert.deepEqual(replies.map((r) => r.payload), [{ text: 'Let me check that for you.' }]);
  assert.deepEqual(media, []);
  assert.ok(state.deliveredTexts.has('Let me check that for you.'));
  assert.ok(logLines.some((line) =>
    line.includes('deliver kind=block') && line.includes('Let me check that for you.'),
  ));
});

await test('kind=block duplicate text is skipped', async () => {
  const { state, replies } = createState();
  await deliverDispatchPayload({ text: 'hi' }, { kind: 'block' }, state);
  await deliverDispatchPayload({ text: 'hi' }, { kind: 'block' }, state);
  assert.equal(replies.length, 1);
});

await test('kind=block forwards new media then sends leftover text', async () => {
  const { state, replies, media } = createState();
  await deliverDispatchPayload(
    { text: 'see image', mediaUrl: 'https://cdn/a.png' },
    { kind: 'block' },
    state,
  );
  assert.deepEqual(media, ['https://cdn/a.png']);
  assert.deepEqual(replies.map((r) => r.payload), [{ text: 'see image' }]);
});

await test('kind=tool forwards media only and never sends tool text', async () => {
  const { state, replies, media } = createState();
  await deliverDispatchPayload(
    { text: 'exec running', mediaUrl: 'https://cdn/tool.png' },
    { kind: 'tool' },
    state,
  );
  assert.deepEqual(media, ['https://cdn/tool.png']);
  assert.deepEqual(replies, []);
});

await test('kind=final is skipped when the same block text was already sent', async () => {
  const { state, replies } = createState();
  await deliverDispatchPayload({ text: 'answer' }, { kind: 'block' }, state);
  await deliverDispatchPayload({ text: 'answer' }, { kind: 'final' }, state);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.kind, 'block');
});

await test('kind=final still sends a later different answer', async () => {
  const { state, replies } = createState();
  await deliverDispatchPayload({ text: 'first round' }, { kind: 'block' }, state);
  await deliverDispatchPayload({ text: 'second round' }, { kind: 'final' }, state);
  assert.deepEqual(replies.map((r) => r.payload.text), ['first round', 'second round']);
});

await test('kind=block voice payload goes through deliverReply intact', async () => {
  const { state, replies, media } = createState();
  await deliverDispatchPayload(
    { text: 'hello', audioAsVoice: true },
    { kind: 'block' },
    state,
  );
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.payload.audioAsVoice, true);
  assert.deepEqual(media, []);
});

console.log('\n=== draft reconciliation ===');

await test('kind=block text is skipped when the draft already shows it', async () => {
  const stream = createStreamOwner();
  const absorb = stream.absorbBlock.bind(stream);
  stream.absorbBlock = async (text) => {
    await absorb(text);
    return true;
  };
  const { state, replies } = createState({ streamingController: stream });
  await deliverDispatchPayload({ text: 'streamed already' }, { kind: 'block' }, state);
  assert.deepEqual(replies, []);
  assert.deepEqual(stream.absorbed, ['streamed already']);
});

await test('kind=block text the draft does not show is sent and recorded', async () => {
  const stream = createStreamOwner();
  const { state, replies } = createState({ streamingController: stream });
  await deliverDispatchPayload({ text: 'not streamed' }, { kind: 'block' }, state);
  assert.deepEqual(replies.map((r) => r.payload.text), ['not streamed']);
  assert.deepEqual(stream.noted, ['not streamed']);
});

await test('kind=final sends nothing when the draft shows the whole text, but still forwards media', async () => {
  const stream = createStreamOwner();
  const settle = stream.settle.bind(stream);
  stream.settle = async (text) => {
    await settle(text);
    return { kind: 'none' };
  };
  const { state, replies, media } = createState({ streamingController: stream });
  await deliverDispatchPayload(
    { text: 'done', mediaUrl: 'https://cdn/a.png' },
    { kind: 'final' },
    state,
  );
  assert.deepEqual(replies, []);
  assert.deepEqual(media, ['https://cdn/a.png']);
  assert.deepEqual(stream.settled, ['done']);
});

await test('kind=final sends only the missing tail', async () => {
  const stream = createStreamOwner({ settle: async () => ({ kind: 'tail', text: 'rld' }) });
  const { state, replies } = createState({ streamingController: stream });
  await deliverDispatchPayload({ text: 'Hello world' }, { kind: 'final' }, state);
  assert.deepEqual(replies.map((r) => r.payload.text), ['rld']);
  assert.deepEqual(stream.noted, ['rld']);
});

await test('kind=final sends the full text when the draft differs from it', async () => {
  const stream = createStreamOwner();
  const { state, replies } = createState({ streamingController: stream });
  await deliverDispatchPayload({ text: 'fallback text' }, { kind: 'final' }, state);
  assert.deepEqual(replies.map((r) => r.payload.text), ['fallback text']);
  // 静态发送的正文记入已展示内容，后续对账据此判断
  assert.deepEqual(stream.noted, ['fallback text']);
});

await test('kind=final without a draft controller keeps the static behaviour', async () => {
  const { state, replies } = createState();
  await deliverDispatchPayload({ text: 'plain answer' }, { kind: 'final' }, state);
  assert.deepEqual(replies.map((r) => r.payload.text), ['plain answer']);
});

await test('kind=final after a block still forwards only new media', async () => {
  const { state, replies, media } = createState();
  await deliverDispatchPayload(
    { text: 'caption', mediaUrl: 'https://cdn/a.png' },
    { kind: 'block' },
    state,
  );
  await deliverDispatchPayload(
    { text: 'caption', mediaUrl: 'https://cdn/a.png', mediaUrls: ['https://cdn/b.png'] },
    { kind: 'final' },
    state,
  );
  assert.deepEqual(media, ['https://cdn/a.png']);
  assert.equal(replies.length, 2);
  assert.equal(replies[1]?.payload.text, undefined);
  assert.deepEqual(replies[1]?.payload.mediaUrls, ['https://cdn/b.png']);
});

console.log('\n=== delivery outcome ===');

await test('successful delivery reports nothing so the host keeps counting it as delivered', async () => {
  const { state } = createState();
  assert.equal(await deliverDispatchPayload({ text: 'ok' }, { kind: 'final' }, state), undefined);
});

await test('kind=block reports visibleReplySent=false when the send fails and allows a retry', async () => {
  const { state, replies } = createState({
    deliverReply: async (payload, info) => {
      replies.push({ payload, kind: info?.kind });
      return { visibleReplySent: false };
    },
  });
  const outcome = await deliverDispatchPayload({ text: 'retry me' }, { kind: 'block' }, state);
  assert.deepEqual(outcome, { visibleReplySent: false });
  assert.equal(state.deliveredTexts.has('retry me'), false);
  await deliverDispatchPayload({ text: 'retry me' }, { kind: 'block' }, state);
  assert.equal(replies.length, 2);
});

await test('kind=block stays visible when its text was already sent and all new media fail', async () => {
  const { state } = createState();
  state.ctx.sendMedia = async () => ({ error: 'http 400' });
  await deliverDispatchPayload({ text: 'see image' }, { kind: 'block' }, state);
  const outcome = await deliverDispatchPayload(
    { text: 'see image', mediaUrl: 'https://cdn/a.png' },
    { kind: 'block' },
    state,
  );
  assert.equal(outcome, undefined);
});

await test('kind=block stays visible when the draft shows the text and all new media fail', async () => {
  const stream = createStreamOwner({ async absorbBlock() { return true; } });
  const { state } = createState({ streamingController: stream });
  state.ctx.sendMedia = async () => ({ error: 'http 400' });
  const outcome = await deliverDispatchPayload(
    { text: 'shown', mediaUrl: 'https://cdn/a.png' },
    { kind: 'block' },
    state,
  );
  assert.equal(outcome, undefined);
});

await test('kind=block stays visible when the text fails but its media was sent', async () => {
  const { state } = createState({ deliverReply: async () => ({ visibleReplySent: false }) });
  const outcome = await deliverDispatchPayload(
    { text: 'see image', mediaUrl: 'https://cdn/a.png' },
    { kind: 'block' },
    state,
  );
  assert.equal(outcome, undefined);
  assert.equal(state.deliveredTexts.has('see image'), false);
});

await test('kind=final reports visibleReplySent=false when the send fails and keeps media retryable', async () => {
  const { state, replies } = createState({
    deliverReply: async (payload, info) => {
      replies.push({ payload, kind: info?.kind });
      return { visibleReplySent: false };
    },
  });
  const outcome = await deliverDispatchPayload(
    { text: 'answer', mediaUrl: 'https://cdn/a.png' },
    { kind: 'final' },
    state,
  );
  assert.deepEqual(outcome, { visibleReplySent: false });
  assert.equal(state.deliveredTexts.has('answer'), false);
  assert.equal(state.deliveredMediaUrls.has('https://cdn/a.png'), false);
});

await test('kind=block voice payload reports the outcome of deliverReply', async () => {
  const { state } = createState({ deliverReply: async () => ({ visibleReplySent: false }) });
  const outcome = await deliverDispatchPayload(
    { text: 'hello', audioAsVoice: true },
    { kind: 'block' },
    state,
  );
  assert.deepEqual(outcome, { visibleReplySent: false });
  assert.equal(state.deliveredTexts.has('hello'), false);
});

console.log('\n=== helpers ===');

await test('formatLogTextPreview shows delivered text and clips long payloads', () => {
  assert.equal(formatLogTextPreview(''), '');
  assert.equal(formatLogTextPreview('  好的，开始调用  '), ' text="好的，开始调用"');
  assert.equal(formatLogTextPreview('a\nb'), ' text="a b"');
  const long = 'x'.repeat(201);
  const preview = formatLogTextPreview(long);
  assert.equal(preview.includes('x'.repeat(200) + '...'), true);
  assert.equal(preview.includes('x'.repeat(201)), false);
});

await test('filterDeliveredMedia drops already forwarded urls', () => {
  const filtered = filterDeliveredMedia(
    { mediaUrl: 'https://cdn/a.png', mediaUrls: ['https://cdn/a.png', 'https://cdn/b.png'] },
    new Set(['https://cdn/a.png']),
  );
  assert.equal(filtered.mediaUrl, undefined);
  assert.deepEqual(filtered.mediaUrls, ['https://cdn/b.png']);
});

await test('media forward failure is logged and does not throw', async () => {
  const { state, logLines } = createState();
  state.ctx.sendMedia = async () => {
    throw new Error('upload failed');
  };
  await deliverDispatchPayload(
    { mediaUrl: 'https://cdn/a.png' },
    { kind: 'tool' },
    state,
  );
  assert.ok(logLines.some((line) => line.includes('media forward failed: upload failed')));
  assert.equal(state.deliveredMediaUrls.has('https://cdn/a.png'), false);
});

await test('a media forward that returns an error is logged, not recorded, and reported for kind=tool', async () => {
  const { state, logLines } = createState();
  state.ctx.sendMedia = async () => ({ error: 'http 400' });
  const outcome = await deliverDispatchPayload(
    { mediaUrl: 'https://cdn/a.png' },
    { kind: 'tool' },
    state,
  );
  assert.deepEqual(outcome, { visibleReplySent: false });
  assert.ok(logLines.some((line) => line.includes('media forward failed: http 400')));
  assert.equal(state.deliveredMediaUrls.has('https://cdn/a.png'), false);
});

await test('a tool payload whose media was already forwarded is not reported as a failure', async () => {
  const { state } = createState();
  await deliverDispatchPayload({ mediaUrl: 'https://cdn/a.png' }, { kind: 'tool' }, state);
  const outcome = await deliverDispatchPayload({ mediaUrl: 'https://cdn/a.png' }, { kind: 'tool' }, state);
  assert.equal(outcome, undefined);
});

await test('a failed media forward stays visible when the accompanying text is sent', async () => {
  const { state } = createState();
  state.ctx.sendMedia = async () => ({ error: 'http 400' });
  const outcome = await deliverDispatchPayload(
    { text: 'see image', mediaUrl: 'https://cdn/a.png' },
    { kind: 'block' },
    state,
  );
  assert.equal(outcome, undefined);
  assert.ok(state.deliveredTexts.has('see image'));
});
