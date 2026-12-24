/**
 * 被引用消息的附件传给模型
 *
 * 覆盖：
 *   - resolveQuotedAttachments：从引用事件自带的附件取出图片、语音、文件
 *   - attachmentProcessor：被引用附件单独写入 ctx.state.quotedAttachments，不混入 processedAttachments
 *   - assembleBody：引用块带上语音转录/文件描述，动态上下文标注引用图片
 *   - buildCtxPayload：被引用附件排在当前消息附件之前传给宿主
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { it, vi } from 'vitest';
import type { ResolvedQuote } from '@tencent-connect/qqbot-nodejs';

vi.mock('../src/adapter/media.js', () => ({
  downloadRemoteMedia: vi.fn(async (opts: { url: string }) => ({ path: local(opts.url.split('/').pop() ?? 'media') })),
}));
vi.mock('../src/adapter/resolve.js', () => ({ getAdapters: () => ({ getConfig: () => ({}) }) }));

import {
  attachmentProcessor,
  resolveQuotedAttachments,
  type ProcessedAttachments,
} from '../src/middleware/attachment.js';
import type { MessageAttachment } from '../src/types.js';
import { downloadRemoteMedia } from '../src/adapter/media.js';
import { assembleBody } from '../src/dispatch/body-assembler.js';
import { buildCtxPayload } from '../src/dispatch/ctx-builder.js';

// ── 测试数据 ──────────────────────────────────────────────

const BASE = 'https://multimedia.nt.qq.com.cn';

/** 下载 mock 落盘路径：/tmp/qqbot/<文件名> */
function local(filename: string): string {
  return `/tmp/qqbot/${filename}`;
}

function image(url: string, filename = 'a.png'): MessageAttachment {
  return { content_type: 'image/png', url, filename };
}

function quoteWith(attachments: ResolvedQuote['attachments']): ResolvedQuote {
  return {
    refKey: 'REFIDX_1',
    source: 'msg_elements',
    rawContent: '',
    text: '[image: quoted.png]',
    attachments,
  };
}

const QUOTED_IMAGE = { contentType: 'image/png', url: `${BASE}/quoted.png`, filename: 'quoted.png' };

function processed(images: string[], types = images.map(() => 'image/png')): ProcessedAttachments {
  return {
    voiceText: '',
    imageUrls: images,
    otherInfo: '',
    transcripts: [],
    localMediaPaths: images,
    localMediaTypes: types,
    remoteMediaUrls: [],
  };
}

// ── resolveQuotedAttachments ──────────────────────────────

it('从引用事件自带的附件取出图片、语音、文件', () => {
  const attachments = resolveQuotedAttachments(quoteWith([
    QUOTED_IMAGE,
    { contentType: 'audio/silk', url: `${BASE}/v.silk`, filename: 'v.silk', asrText: '你好' },
    { contentType: 'video/mp4', url: `${BASE}/v.mp4`, filename: 'v.mp4' },
  ]));

  assert.deepEqual(attachments, [
    image(`${BASE}/quoted.png`, 'quoted.png'),
    { content_type: 'audio/silk', url: `${BASE}/v.silk`, filename: 'v.silk', asr_refer_text: '你好' },
    { content_type: 'video/mp4', url: `${BASE}/v.mp4`, filename: 'v.mp4' },
  ]);
});

it('没有 content_type 的附件按二进制文件处理', () => {
  const attachments = resolveQuotedAttachments(quoteWith([{ contentType: '', url: `${BASE}/a.bin` }]));

  assert.deepEqual(attachments, [{ content_type: 'application/octet-stream', url: `${BASE}/a.bin` }]);
});

it('只有文件名、没有 URL 的附件不带入', () => {
  assert.deepEqual(resolveQuotedAttachments(quoteWith([{ contentType: 'image/png', url: '', filename: 'a.png' }])), []);
});

it('协议相对地址补全为 HTTPS', () => {
  const attachments = resolveQuotedAttachments(quoteWith([{ contentType: 'image/png', url: '//example.com/a.png' }]));

  assert.deepEqual(attachments, [{ content_type: 'image/png', url: 'https://example.com/a.png' }]);
});

it('与当前消息附件 URL 相同的被引用附件被去重', () => {
  assert.deepEqual(resolveQuotedAttachments(quoteWith([QUOTED_IMAGE]), new Set([`${BASE}/quoted.png`])), []);
});

it('没有引用消息或引用附件为空时返回空列表', () => {
  assert.deepEqual(resolveQuotedAttachments(undefined), []);
  assert.deepEqual(resolveQuotedAttachments(quoteWith(undefined)), []);
});

// ── attachmentProcessor ───────────────────────────────────

function makeCtx(input: { attachments?: MessageAttachment[]; quote?: ResolvedQuote } = {}) {
  return {
    message: {
      kind: 'group',
      senderId: 'sender-1',
      groupOpenid: 'group-openid-1',
      content: '这个是什么',
      attachments: input.attachments ?? [],
      msgIdx: 'REFIDX_2',
    },
    state: input.quote ? { quote: input.quote } : {},
    log: { info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as never;
}

function stateOf(ctx: unknown): Record<string, unknown> {
  return (ctx as { state: Record<string, unknown> }).state;
}

it('attachmentProcessor 只在 QQ 或保存结果明确给出 MP4 时保留视频类型', async () => {
  const binary = 'application/octet-stream';
  const mp4 = 'video/mp4';
  const ctx = makeCtx({ attachments: [
    { content_type: mp4, url: `${BASE}/declared` },
    { content_type: binary, url: `${BASE}/detected` },
    { content_type: '', url: `${BASE}/missing` },
    { content_type: binary, url: `${BASE}/unknown.mp4`, filename: 'unknown.mp4' },
    { content_type: 'application/pdf', url: `${BASE}/conflict` },
  ] });
  vi.mocked(downloadRemoteMedia)
    .mockResolvedValueOnce({ path: local('declared') })
    .mockResolvedValueOnce({ path: local('detected'), contentType: mp4 })
    .mockResolvedValueOnce({ path: local('missing'), contentType: mp4 })
    .mockResolvedValueOnce({ path: local('unknown.mp4') })
    .mockResolvedValueOnce({ path: local('conflict'), contentType: mp4 });

  await attachmentProcessor({ getRuntime: () => ({}) })(ctx, async () => undefined);

  const current = stateOf(ctx).processedAttachments as ProcessedAttachments;
  assert.deepEqual(current.localMediaPaths, ['declared', 'detected', 'missing', 'unknown.mp4', 'conflict'].map(local));
  assert.deepEqual(current.localMediaTypes, [mp4, mp4, mp4, binary, binary]);
  const payload = buildCtxPayload({
    ctx, msg: {}, envelope: { chatScope: 'group' }, route: {}, assembled: { rawBody: '' },
    adapters: { buildInboundContext: (p: unknown) => p },
  } as never);
  assert.deepEqual(payload.extra.MediaTypes, current.localMediaTypes);
  assert.equal(payload.extra.MediaType, mp4);
});

it('attachmentProcessor 被引用附件与当前消息附件分别存放', async () => {
  const ctx = makeCtx({
    attachments: [image(`${BASE}/current.png`, 'current.png')],
    quote: quoteWith([QUOTED_IMAGE]),
  });
  const next = vi.fn(async () => undefined);

  await attachmentProcessor({ getRuntime: () => ({}) })(ctx, next);

  const current = stateOf(ctx).processedAttachments as ProcessedAttachments;
  const quoted = stateOf(ctx).quotedAttachments as ProcessedAttachments;
  assert.deepEqual(current.imageUrls, [local('current.png')]);
  assert.deepEqual(current.localMediaPaths, [local('current.png')]);
  assert.deepEqual(quoted.imageUrls, [local('quoted.png')]);
  assert.deepEqual(quoted.localMediaTypes, ['image/png']);
  assert.equal(next.mock.calls.length, 1);
});

it('attachmentProcessor 当前消息只有文字时也处理被引用附件', async () => {
  const ctx = makeCtx({ quote: quoteWith([QUOTED_IMAGE]) });

  await attachmentProcessor({ getRuntime: () => ({}) })(ctx, async () => undefined);

  assert.equal(stateOf(ctx).processedAttachments, undefined);
  assert.deepEqual((stateOf(ctx).quotedAttachments as ProcessedAttachments).imageUrls, [local('quoted.png')]);
});

it('attachmentProcessor 被引用的文件下载后写入 otherInfo', async () => {
  const ctx = makeCtx({ quote: quoteWith([{ contentType: 'video/mp4', url: `${BASE}/v.mp4`, filename: 'v.mp4' }]) });

  await attachmentProcessor({ getRuntime: () => ({}) })(ctx, async () => undefined);

  const quoted = stateOf(ctx).quotedAttachments as ProcessedAttachments;
  assert.equal(quoted.otherInfo, `[Attachment: ${local('v.mp4')}]`);
  assert.deepEqual(quoted.localMediaPaths, [local('v.mp4')]);
  assert.deepEqual(quoted.localMediaTypes, ['video/mp4']);
});

it('attachmentProcessor 被引用附件没有 URL 时两个字段都不写', async () => {
  const ctx = makeCtx({ quote: quoteWith([{ contentType: 'image/png', url: '', filename: 'a.png' }]) });

  await attachmentProcessor({ getRuntime: () => ({}) })(ctx, async () => undefined);

  assert.deepEqual(Object.keys(stateOf(ctx)), ['quote']);
});

it('attachmentProcessor 没有引用消息时 processedAttachments 与改动前一致', async () => {
  const ctx = makeCtx({ attachments: [image(`${BASE}/current.png`, 'current.png')] });

  await attachmentProcessor({ getRuntime: () => ({}) })(ctx, async () => undefined);

  const current = stateOf(ctx).processedAttachments as ProcessedAttachments;
  assert.deepEqual(current.imageUrls, [local('current.png')]);
  assert.equal(stateOf(ctx).quotedAttachments, undefined);
});

// ── assembleBody ──────────────────────────────────────────

it('assembleBody 引用块带上有内容的被引用附件，动态上下文标注引用图片', () => {
  const ctx = makeCtx({ quote: quoteWith([QUOTED_IMAGE]) });
  const state = stateOf(ctx);
  state.quotedAttachments = {
    ...processed([local('quoted.png')]),
    otherInfo: `[Attachment: ${local('v.mp4')}]`,
    localMediaPaths: [local('quoted.png'), local('v.mp4')],
    localMediaTypes: ['image/png', 'application/octet-stream'],
  };
  state.processedAttachments = processed([local('current.png')]);

  const assembled = assembleBody(ctx, (ctx as { message: never }).message, { accountId: 'acc-1' } as never);

  assert.ok(assembled.agentBody.includes('[Quoted message begins]\n[image: quoted.png]\n'));
  assert.match(assembled.agentBody, /- Quoted images: \/tmp\/qqbot\/quoted\.png\n- Images: \/tmp\/qqbot\/current\.png\n/);
  assert.ok(assembled.webBody.includes(`[image: quoted.png]\n[Attachment: ${local('v.mp4')}]\n[Quoted message ends]`));
});

it('assembleBody 没有被引用附件时输出格式不变', () => {
  const ctx = makeCtx();
  stateOf(ctx).processedAttachments = processed([local('current.png')]);

  const assembled = assembleBody(ctx, (ctx as { message: never }).message, { accountId: 'acc-1' } as never);

  assert.match(assembled.agentBody, /- Images: \/tmp\/qqbot\/current\.png\n/);
  assert.doesNotMatch(assembled.agentBody, /Quoted images/);
});

// ── buildCtxPayload ───────────────────────────────────────

it('buildCtxPayload 传给宿主的媒体按被引用附件在前、当前消息附件在后排列', () => {
  const ctx = {
    state: {
      policy: {},
      processedAttachments: {
        ...processed([local('voice.wav')], ['audio/wav']),
        remoteMediaUrls: ['https://example.com/current-fallback.png'],
      },
      quotedAttachments: {
        ...processed([local('quoted.png')]),
        remoteMediaUrls: ['https://example.com/quoted-fallback.png'],
      },
    },
  };
  const envelope = {
    chatScope: 'group',
    groupId: 'group-openid-1',
    senderId: 'sender-1',
    messageId: 'msg-1',
    content: 'hi',
  };
  const assembled = { webBody: 'hi', agentBody: 'hi', rawBody: 'hi' };
  let captured: Record<string, any> | undefined;
  const adapters = { buildInboundContext: (p: Record<string, any>) => { captured = p; return p; } };

  buildCtxPayload({
    assembled,
    envelope,
    route: { sessionKey: 's', accountId: 'acc-1' },
    msg: { timestamp: 0 },
    ctx,
    adapters,
  } as never);

  assert.deepEqual(captured?.extra.MediaPaths, [local('quoted.png'), local('voice.wav')]);
  assert.deepEqual(captured?.extra.MediaTypes, ['image/png', 'audio/wav']);
  assert.deepEqual(captured?.extra.MediaUrls, ['https://example.com/quoted-fallback.png', 'https://example.com/current-fallback.png']);
});

it('buildCtxPayload MP4 在前、WAV 在后时语音仍标 audio/wav', () => {
  const ctx = {
    state: {
      policy: {},
      processedAttachments: processed(
        [local('clip.mp4'), local('voice.wav')],
        ['video/mp4', 'audio/wav'],
      ),
    },
  };
  const payload = buildCtxPayload({
    ctx,
    msg: {},
    envelope: { chatScope: 'group', groupId: 'group-openid-1', senderId: 'sender-1', messageId: 'msg-1' },
    route: {},
    assembled: { rawBody: '' },
    adapters: { buildInboundContext: (p: unknown) => p },
  } as never);

  assert.deepEqual(payload.media, [
    { contentType: 'audio/wav', localPath: local('voice.wav'), url: undefined },
  ]);
  assert.deepEqual(payload.extra.MediaPaths, [local('clip.mp4'), local('voice.wav')]);
  assert.deepEqual(payload.extra.MediaTypes, ['video/mp4', 'audio/wav']);
});
