/**
 * 派发：宿主支持会话队列时，把消息的排队交给宿主（/steer 由此生效）；
 * 交给媒体发送层的回复保留语音类型。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, it as test, vi } from 'vitest';

const { dispatchReply, inboundRun, mediaSend } = vi.hoisted(() => ({
  dispatchReply: vi.fn(async (_params: any) => ({ status: 'ok' })),
  inboundRun: vi.fn(),
  mediaSend: vi.fn(async (_params: unknown) => ({ messageId: 'media' })),
}));

vi.mock('../src/outbound/media-send.js', () => ({ sendMedia: mediaSend }));

let adapters: Record<string, unknown>;

vi.mock('../src/adapter/resolve.js', () => ({ getAdapters: () => adapters }));
vi.mock('../src/outbound/outbound-service.js', () => ({
  sendText: vi.fn(async () => ({})),
  getGateway: () => undefined,
}));
vi.mock('../src/features/history-store.js', () => ({ clearGroupHistory: vi.fn() }));

import { dispatchToOpenClaw } from '../src/dispatch/dispatch.js';

const ACCOUNT = { accountId: 'acc', config: {} } as never;
const MSG = {
  messageId: 'm1',
  content: 'hello',
  senderId: 'u1',
  timestamp: '2026-12-15T10:00:00+08:00',
  replyTarget: { scope: 'c2c', targetId: 'u1' },
} as never;

const CTX = { state: {}, message: MSG, signal: undefined } as never;

/** 模拟宿主：取出 resolveTurn 的结果并执行其中的 runDispatch。 */
inboundRun.mockImplementation(async (params: any) => {
  const turn = params.adapter.resolveTurn();
  await turn.runDispatch();
  return {};
});

function setAdapters(overrides: Record<string, unknown>): void {
  adapters = {
    inboundRun,
    dispatchReply,
    resolveAgentRoute: () => ({ sessionKey: 'qqbot:acc:u1', accountId: 'acc' }),
    buildInboundContext: (params: unknown) => params,
    resolveStorePath: () => '',
    getConfig: () => ({}),
    ...overrides,
  };
}

beforeEach(() => {
  dispatchReply.mockClear();
  inboundRun.mockClear();
  mediaSend.mockClear();
});

console.log('\n=== dispatchReplyFromConfig ===');

await test('the host queue entry point is passed to the dispatcher', async () => {
  const dispatchReplyFromConfig = async () => ({ status: 'ready' });
  setAdapters({ dispatchReplyFromConfig });
  await dispatchToOpenClaw(CTX, MSG, ACCOUNT, {} as never);
  assert.equal(dispatchReply.mock.calls.length, 1);
  assert.equal(dispatchReply.mock.calls[0]?.[0].dispatchReplyFromConfig, dispatchReplyFromConfig);
});

await test('hosts without the entry point keep the current dispatch call', async () => {
  setAdapters({ dispatchReplyFromConfig: null });
  await dispatchToOpenClaw(CTX, MSG, ACCOUNT, {} as never);
  assert.equal(dispatchReply.mock.calls.length, 1);
  assert.equal('dispatchReplyFromConfig' in dispatchReply.mock.calls[0]?.[0], false);
});

await test('the entry point is also passed on hosts without inbound.run', async () => {
  const dispatchReplyFromConfig = async () => ({ status: 'ready' });
  setAdapters({ inboundRun: null, dispatchReplyFromConfig });
  await dispatchToOpenClaw(CTX, MSG, ACCOUNT, {} as never);
  assert.equal(dispatchReply.mock.calls[0]?.[0].dispatchReplyFromConfig, dispatchReplyFromConfig);
});

console.log('\n=== voice replies ===');

await test('a voice reply reaches media sending with its voice type', async () => {
  // 语音文件必须真实存在，音频路径的安全校验才会通过
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-tts-'));
  const audioPath = path.join(dir, 'reply.opus');
  fs.writeFileSync(audioPath, 'audio');
  try {
    setAdapters({ inboundRun: null, dispatchReplyFromConfig: null });
    const runtime = {
      tts: {
        textToSpeech: async () => ({ audioPath }),
        audioFileToSilkBase64: async () => 'QUJD',
      },
    };
    await dispatchToOpenClaw(CTX, MSG, ACCOUNT, runtime as never);
    const deliver = dispatchReply.mock.calls[0]?.[0].dispatcherOptions.deliver;
    await deliver({ text: 'hello', audioAsVoice: true }, undefined);
    assert.equal(mediaSend.mock.calls.length, 1);
    const sent = mediaSend.mock.calls[0]?.[0] as { source: string; mediaKind?: string };
  assert.equal(sent.mediaKind, 'voice');
  assert.equal(sent.source, 'QUJD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
