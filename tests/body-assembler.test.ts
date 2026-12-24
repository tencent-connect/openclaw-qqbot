/**
 * body-assembler 单元测试
 *
 * 锁定五层组装协议（webBody / agentBody / rawBody / systemPrompt）的输出格式，
 * 防止后续重构破坏协议兼容性。
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol';
import { assembleBody } from '../src/dispatch/body-assembler.js';
import type { VoiceTranscript } from '../src/utils/voice-text.js';
import type { ProcessedAttachments } from '../src/middleware/attachment.js';
import { it as test, vi } from 'vitest';

// 引用键 → 本地记录的消息 ID；用来模拟 SDK 在 msg_elements 路径上不带 entry 的情况
const refIndexStore = vi.hoisted(() => {
  const entries = new Map<string, { messageId?: string }>();
  return {
    entries,
    get: (key: string) => entries.get(key),
  };
});
vi.mock('../src/features/ref-index-store.js', () => ({
  getPersistedRefIndexStore: () => refIndexStore,
  resolveQuotedRefEntry: (quote: { entry?: unknown; source: string; refKey: string }) =>
    quote.entry ?? (quote.source === 'none' ? undefined : refIndexStore.get(quote.refKey)),
}));

// ── 测试基础设施 ──────────────────────────────────────────

function group(title: string) {
  console.log(`\n=== ${title} ===`);
}

// ── ctx / msg / account 最小可用 mock ─────────────────────

interface MakeCtxInput {
  rawContent?: string;
  sanitizedContent?: string;
  kind?: 'group' | 'c2c';
  senderId?: string;
  senderName?: string;
  groupOpenid?: string;
  state?: Record<string, unknown>;
}

function makeCtx(input: MakeCtxInput = {}) {
  const sanitized = input.sanitizedContent ?? input.rawContent ?? '';
  const message = {
    content: sanitized,
    kind: input.kind ?? 'c2c',
    senderId: input.senderId ?? 'sender-1',
    senderName: input.senderName,
    groupOpenid: input.groupOpenid,
    messageId: 'msg-1',
    timestamp: '0',
    rawEventType: 'group_at_message_create',
    attachments: [],
    raw: {},
  } as unknown;
  // 注：assembleBody 只读 ctx.state / ctx.message，不需要完整 MiddlewareContext
  return {
    message,
    state: input.state ?? {},
  } as never;
}

function makeMsg(input: MakeCtxInput = {}) {
  const sanitized = input.sanitizedContent ?? input.rawContent ?? '';
  return {
    content: input.rawContent ?? sanitized,
    kind: input.kind ?? 'c2c',
    senderId: input.senderId ?? 'sender-1',
    senderName: input.senderName,
    groupOpenid: input.groupOpenid,
    messageId: 'msg-1',
    timestamp: '0',
    rawEventType: 'group_at_message_create',
    attachments: [],
    raw: {},
  } as never;
}

const fakeAccountFields = {
  accountId: 'acc-1',
  systemPrompt: undefined,
  config: {},
};
const fakeAccount = fakeAccountFields as never;

// ── Layer 4 · buildDynamicCtx 表驱动 ─────────────────────

group('buildDynamicCtx · Voice/ASR 投影与去重');

interface DynCtxCase {
  name: string;
  processed: ProcessedAttachments;
  expectedContains?: string[];
  expectedNotContains?: string[];
  expectedExact?: string;
}

const dynCtxCases: DynCtxCase[] = [
  {
    name: 'STT 成功：- Voice 用 localPath，- ASR 用 asrReferText',
    processed: makeProcessed({
      transcripts: [
        {
          text: 'hello world',
          source: 'stt',
          localPath: '/tmp/a.wav',
          remoteUrl: 'https://x/a.silk',
          asrReferText: '哈喽 world',
        },
      ],
    }),
    expectedContains: [
      '- Voice: /tmp/a.wav, https://x/a.silk',
      '- ASR: 哈喽 world',
    ],
  },
  {
    name: 'STT 未配置仅有 ASR：- Voice 仅 remoteUrl，- ASR 等于 text',
    processed: makeProcessed({
      transcripts: [
        {
          text: '语音里的话',
          source: 'asr',
          remoteUrl: 'https://x/b.silk',
          asrReferText: '语音里的话',
        },
      ],
    }),
    expectedContains: [
      '- Voice: https://x/b.silk',
      '- ASR: 语音里的话',
    ],
  },
  {
    name: '多条语音：paths/urls 跨条聚合 + 去重',
    processed: makeProcessed({
      transcripts: [
        { text: 't1', source: 'stt', localPath: '/tmp/a.wav', remoteUrl: 'https://x/a.silk' },
        { text: 't2', source: 'stt', localPath: '/tmp/a.wav', remoteUrl: 'https://x/b.silk' }, // localPath 重复
      ],
    }),
    expectedContains: [
      '- Voice: /tmp/a.wav, https://x/a.silk, https://x/b.silk',
    ],
    expectedNotContains: ['/tmp/a.wav, /tmp/a.wav'], // 去重生效
  },
  {
    name: 'fallback 来源：无 ASR 文本时不输出 - ASR 行',
    processed: makeProcessed({
      transcripts: [
        {
          text: '[Voice message - transcription failed]',
          source: 'fallback',
          remoteUrl: 'https://x/c.silk',
        },
      ],
    }),
    expectedContains: ['- Voice: https://x/c.silk'],
    expectedNotContains: ['- ASR'],
  },
  {
    name: '无附件：返回空字符串',
    processed: makeProcessed({}),
    expectedExact: '',
  },
  {
    name: '仅图片：仅输出 - Images',
    processed: makeProcessed({ imageUrls: ['https://x/img1.jpg', 'https://x/img2.jpg'] }),
    expectedContains: ['- Images: https://x/img1.jpg, https://x/img2.jpg'],
    expectedNotContains: ['- Voice', '- ASR'],
  },
];

for (const c of dynCtxCases) {
  test(c.name, () => {
    const ctx = makeCtx({ state: { processedAttachments: c.processed } });
    const msg = makeMsg();
    const { agentBody } = assembleBody(ctx, msg, fakeAccount);
    if (c.expectedExact !== undefined) {
      // 没附件时 dynamicCtx='' & userMessage=''（content 也为空），整体应为空
      assert.strictEqual(agentBody, c.expectedExact, `agentBody:\n${agentBody}`);
      return;
    }
    for (const need of c.expectedContains ?? []) {
      assert.ok(agentBody.includes(need), `期望包含 [${need}]，实际:\n${agentBody}`);
    }
    for (const noNeed of c.expectedNotContains ?? []) {
      assert.ok(!agentBody.includes(noNeed), `期望不含 [${noNeed}]，实际:\n${agentBody}`);
    }
  });
}

// ── Layer 1-3 · userContent / quotePart / userMessage ────

group('userMessage · 群消息带 [Sender] + (@you)');

test('群被@：[Nick (openid)] content (@you)', () => {
  const ctx = makeCtx({
    sanitizedContent: 'hi bot',
    kind: 'group',
    senderId: 'u123',
    senderName: 'Alice',
    state: { mention: { wasMentioned: true } },
  });
  const msg = makeMsg({
    sanitizedContent: 'hi bot',
    kind: 'group',
    senderId: 'u123',
    senderName: 'Alice',
  });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(agentBody, '[Alice (u123)] hi bot (@you)', agentBody);
});

test('群未被@：无 (@you) 后缀', () => {
  const ctx = makeCtx({
    sanitizedContent: 'random chat',
    kind: 'group',
    senderId: 'u1',
    senderName: 'Bob',
    state: { mention: { wasMentioned: false } },
  });
  const msg = makeMsg({ sanitizedContent: 'random chat', kind: 'group', senderId: 'u1', senderName: 'Bob' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(agentBody, '[Bob (u1)] random chat', agentBody);
});

test('DM：无 sender 前缀、无 (@you)', () => {
  const ctx = makeCtx({ sanitizedContent: 'hello', kind: 'c2c', senderId: 'u1' });
  const msg = makeMsg({ sanitizedContent: 'hello', kind: 'c2c', senderId: 'u1' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(agentBody, 'hello', agentBody);
});

test('senderName 已含 senderId：避免双重包裹', () => {
  const ctx = makeCtx({
    sanitizedContent: 'msg',
    kind: 'group',
    senderId: 'abc',
    senderName: 'Nick (abc)',
  });
  const msg = makeMsg({ sanitizedContent: 'msg', kind: 'group', senderId: 'abc', senderName: 'Nick (abc)' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(agentBody, '[Nick (abc)] msg', agentBody);
});

// ── Layer 2 · quotePart ──────────────────────────────────

group('quotePart · 引用消息块');

test('有 quote.text：标准 begins/ends 块', () => {
  const ctx = makeCtx({
    sanitizedContent: '回复内容',
    kind: 'c2c',
    state: { quote: { refKey: 'r1', source: 'store', text: '原话' } },
  });
  const msg = makeMsg({ sanitizedContent: '回复内容' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(agentBody.startsWith('[Quoted message begins]\n原话\n[Quoted message ends]\n'), agentBody);
  assert.ok(agentBody.endsWith('回复内容'), agentBody);
});

test('quote 无 text：fallback Original content unavailable', () => {
  const ctx = makeCtx({
    sanitizedContent: 'reply',
    kind: 'c2c',
    state: { quote: { refKey: 'r1', source: 'store', text: '' } },
  });
  const msg = makeMsg({ sanitizedContent: 'reply' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(agentBody.includes('Original content unavailable'), agentBody);
});

test('quote 命中本地记录：引用块末尾带一行 message_id 提示', () => {
  const ctx = makeCtx({
    sanitizedContent: '撤回这条消息',
    kind: 'c2c',
    state: {
      quote: { refKey: 'r1', source: 'store', text: '原话', entry: { messageId: 'm-quoted', isBot: true } },
    },
  });
  const msg = makeMsg({ sanitizedContent: '撤回这条消息' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(
    agentBody.startsWith('[Quoted message begins]\n原话\n[message_id: m-quoted]\n[Quoted message ends]\n'),
    agentBody,
  );
});

test('quote 来自消息自带的引用内容（没有 entry）：用引用键查本地记录补出 message_id 提示', () => {
  refIndexStore.entries.set('r1', { messageId: 'm-looked-up' });
  const ctx = makeCtx({
    sanitizedContent: '撤回这条消息',
    kind: 'c2c',
    state: { quote: { refKey: 'r1', source: 'msg_elements', text: '原话' } },
  });
  const msg = makeMsg({ sanitizedContent: '撤回这条消息' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(agentBody.includes('\n[message_id: m-looked-up]\n[Quoted message ends]\n'), agentBody);
});

test('quote 未命中本地记录：不带 message_id 提示', () => {
  refIndexStore.entries.clear();
  const ctx = makeCtx({
    sanitizedContent: '撤回这条消息',
    kind: 'c2c',
    state: { quote: { refKey: 'r1', source: 'msg_elements', text: '原话' } },
  });
  const msg = makeMsg({ sanitizedContent: '撤回这条消息' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(!agentBody.includes('[message_id:'), agentBody);
});

// ── Layer 5 · agentBody 历史前缀 / 命令直通 ──────────────

group('agentBody · history 前缀 / 命令直通');

test('群被@且有 history：前置 [Chat history begins] 块', () => {
  const ctx = makeCtx({
    sanitizedContent: '问题',
    kind: 'group',
    senderId: 'u1',
    senderName: 'Me',
    state: {
      mention: { wasMentioned: true },
      history: [
        { senderId: 'a', senderName: 'A', content: 'msg-a', timestamp: 0, messageId: 'm1' },
        { senderId: 'b', senderName: 'B', content: 'msg-b', timestamp: 0, messageId: 'm2' },
      ],
    },
  });
  const msg = makeMsg({ sanitizedContent: '问题', kind: 'group', senderId: 'u1', senderName: 'Me' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(
    agentBody.startsWith('[Chat history begins]\n'),
    `agentBody=\n${agentBody}`,
  );
  assert.ok(agentBody.includes('[A (a)] msg-a\n[B (b)] msg-b\n\n[Chat history ends]\n[Current message]\n'), agentBody);
  assert.ok(agentBody.endsWith('[Me (u1)] 问题 (@you)'), agentBody);
});

test('群未被@：不前置 history 块', () => {
  const ctx = makeCtx({
    sanitizedContent: 'plain',
    kind: 'group',
    senderId: 'u1',
    senderName: 'Me',
    state: {
      mention: { wasMentioned: false },
      history: [{ senderId: 'a', senderName: 'A', content: 'msg-a', timestamp: 0, messageId: 'm1' }],
    },
  });
  const msg = makeMsg({ sanitizedContent: 'plain', kind: 'group', senderId: 'u1', senderName: 'Me' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.ok(!agentBody.includes('[Chat messages since'), agentBody);
});

test('斜杠命令：直通 userContent，去除一切装饰', () => {
  const ctx = makeCtx({
    sanitizedContent: '/help',
    kind: 'group',
    senderId: 'u1',
    senderName: 'Me',
    state: {
      mention: { wasMentioned: true },
      history: [{ senderId: 'a', senderName: 'A', content: 'noise', timestamp: 0, messageId: 'm1' }],
    },
  });
  const msg = makeMsg({ sanitizedContent: '/help', kind: 'group', senderId: 'u1', senderName: 'Me' });
  const { agentBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(agentBody, '/help', agentBody);
});

// ── 字段语义 · webBody / rawBody / systemPrompt ──────────

group('字段语义');

function assembleForward(elements: unknown[], msgType = 102, quoted = false) {
  const event = dispatchEvent('GROUP_AT_MESSAGE_CREATE', {
    author: { member_openid: 'sender' }, content: '[聊天记录]', message_type: msgType, msg_elements: elements,
  }, 'test');
  assert.ok(event.action === 'message');
  const message = event.msg;
  const state = quoted ? { quote: { source: 'msg_elements', text: '引用原文' } } : {};
  return assembleBody({ message, state } as never, message as never, fakeAccount);
}

test('合并转发按顺序保留嵌套正文，不把转发里的命令当成本轮命令', () => {
  const body = assembleForward([{ content: '摘要', msg_elements: [
    { content: '/help' }, { msg_elements: [{ content: '会议改到周五' }] },
  ] }, { content: '收到' }]);
  assert.match(body.agentBody, /\[Reference message begins\][\s\S]*\/help[\s\S]*会议改到周五[\s\S]*收到/);
  assert.equal(body.rawBody, '[聊天记录]');
  assert.equal(body.webBody, '[聊天记录]');
});

test('合并转发有引用仍带正文，普通引用不重复展开', () => {
  const elements = [{ content: '引用原文', msg_elements: [{ content: '内层' }] }];
  const body = assembleForward(elements, 102, true).agentBody;
  assert.match(body, /内层/);
  assert.equal(body.split('引用原文').length, 2);
  assert.doesNotMatch(assembleForward(elements, 103, true).agentBody, /内层/);
  assert.doesNotMatch(assembleForward(elements, 0).agentBody, /内层/);
  assert.match(assembleForward([]).agentBody, /聊天记录/);
});

test('合并转发限制深度、遍历节点数和正文长度', () => {
  let tree: unknown[] = [{ content: 'too deep' }];
  for (let i = 0; i < 5; i++) tree = [{ msg_elements: tree }];
  for (const elements of [tree, [...Array(100).fill({}), { content: 'too many' }],
    [{ content: 'x'.repeat(31000) + 'too long' }]]) {
    const body = assembleForward(elements).agentBody;
    assert.match(body, /truncated/);
    assert.doesNotMatch(body, /too (deep|many|long)/);
    assert.ok(body.length < 30200);
  }
});

test('rawBody = msg.content 原文，与 sanitized 区分', () => {
  const ctx = makeCtx({
    sanitizedContent: '清洗后',
    kind: 'c2c',
  });
  const msg = makeMsg({ rawContent: '原始<@xxx> 清洗后', sanitizedContent: '清洗后' });
  const { rawBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(rawBody, '原始<@xxx> 清洗后', rawBody);
});

test('webBody 当前等于 userContent（未对接 formatInboundEnvelope）', () => {
  const ctx = makeCtx({ sanitizedContent: 'hi', kind: 'c2c' });
  const msg = makeMsg({ sanitizedContent: 'hi' });
  const { webBody } = assembleBody(ctx, msg, fakeAccount);
  assert.strictEqual(webBody, 'hi', webBody);
});

test('systemPrompt：account.systemPrompt trim 后取值；空字符串变 undefined', () => {
  const ctx = makeCtx({ sanitizedContent: 'hi' });
  const msg = makeMsg({ sanitizedContent: 'hi' });
  const sp1 = assembleBody(ctx, msg, { ...fakeAccountFields, systemPrompt: '  你是助手  ' } as never).systemPrompt;
  assert.strictEqual(sp1, '你是助手');
  const sp2 = assembleBody(ctx, msg, { ...fakeAccountFields, systemPrompt: '   ' } as never).systemPrompt;
  assert.strictEqual(sp2, undefined);
});

// ── 辅助 ─────────────────────────────────────────────────

function makeProcessed(input: {
  imageUrls?: string[];
  transcripts?: VoiceTranscript[];
  voiceText?: string;
  otherInfo?: string;
}): ProcessedAttachments {
  return {
    imageUrls: input.imageUrls ?? [],
    transcripts: input.transcripts ?? [],
    voiceText: input.voiceText ?? '',
    otherInfo: input.otherInfo ?? '',
    localMediaPaths: [],
    localMediaTypes: [],
    remoteMediaUrls: [],
  };
}
