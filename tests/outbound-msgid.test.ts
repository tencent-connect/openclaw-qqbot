/**
 * 过期 msg_id：平台明确拒绝被动回复的 msg_id 时，去掉 msg_id 重试一次并标记失效。
 * 这里用替身网关，只看出站服务自身的重发；网关补 msg_id 的行为见 gateway-msgid.test.ts。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, it as test, vi } from 'vitest';
import type { ResolvedQQBotAccount } from '../src/types.js';
import {
  registerGateway,
  sendText,
  unregisterGateway,
} from '../src/outbound/outbound-service.js';
import { sendMedia } from '../src/outbound/media-send.js';
import { noteInboundMessage } from '../src/outbound/passive-msgid.js';

const ACCOUNT = { accountId: 'acc' } as unknown as ResolvedQQBotAccount;
const MINUTE = 60_000;

type Call = { text: string; msgId: string | null | undefined };

function installGateway(responses: Array<Error | { id: string }>): Call[] {
  const calls: Call[] = [];
  registerGateway('acc', {
    async sendText(_target: unknown, text: string, opts: { msgId?: string | null }) {
      calls.push({ text, msgId: opts.msgId });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? { id: 'default' };
    },
  } as never);
  return calls;
}

const START = Date.parse('2026-12-15T10:00:00+08:00');

/** 把系统时间设为 START 之后第 minutes 分钟 */
function at(minutes: number): void {
  vi.setSystemTime(START + minutes * MINUTE);
}

function msgIdRejected(): Error {
  return Object.assign(new Error('msg_id invalid or unauthorized'), { httpStatus: 400 });
}

afterEach(() => {
  unregisterGateway('acc');
  vi.useRealTimers();
});

console.log('\n=== retry without msg_id ===');

await test('a rejected msg_id is retried once without it', async () => {
  const calls = installGateway([msgIdRejected(), { id: 'sent' }]);
  const result = await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm1' });
  assert.deepEqual(result, { messageId: 'sent' });
  assert.deepEqual(calls, [{ text: 'hi', msgId: 'm1' }, { text: 'hi', msgId: null }]);
});

await test('other failures are not retried', async () => {
  const calls = installGateway([Object.assign(new Error('server error'), { httpStatus: 500 })]);
  const result = await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm1' });
  assert.equal(result.error, 'server error');
  assert.equal(calls.length, 1);
});

await test('a failure of the resend itself is returned as a result', async () => {
  const calls = installGateway([msgIdRejected(), Object.assign(new Error('server error'), { httpStatus: 500 })]);
  const result = await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm1' });
  assert.deepEqual(result, { error: 'server error', httpStatus: 500 });
  assert.equal(calls.length, 2);
});

await test('a 400 that does not mention msg_id is not retried', async () => {
  const calls = installGateway([Object.assign(new Error('bad request'), { httpStatus: 400 })]);
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm1' });
  assert.equal(calls.length, 1);
});

await test('a send that carries no msg_id is never retried', async () => {
  const calls = installGateway([msgIdRejected()]);
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT });
  assert.deepEqual(calls, [{ text: 'hi', msgId: null }]);
});

await test('a rejected msg_id stays invalid for later sends in the same process', async () => {
  const calls = installGateway([msgIdRejected(), { id: 'a' }, { id: 'b' }]);
  await sendText({ to: 'c2c:u1', text: 'one', account: ACCOUNT, replyToId: 'm1' });
  await sendText({ to: 'c2c:u1', text: 'two', account: ACCOUNT, replyToId: 'm1' });
  assert.deepEqual(calls.map((c) => c.msgId), ['m1', null, null]);
});

console.log('\n=== window ===');

await test('a message older than the window is answered without msg_id', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-15T11:00:00+08:00'));
  const calls = installGateway([{ id: 'sent' }]);
  noteInboundMessage('acc', 'm-old', '2026-12-15T09:59:00+08:00', 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm-old' });
  assert.deepEqual(calls, [{ text: 'hi', msgId: null }]);
});

await test('a message inside the window is answered with msg_id', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-15T10:59:00+08:00'));
  const calls = installGateway([{ id: 'sent' }]);
  noteInboundMessage('acc', 'm-new', '2026-12-15T10:00:00+08:00', 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm-new' });
  assert.deepEqual(calls, [{ text: 'hi', msgId: 'm-new' }]);
});

await test('replyToId null sends without msg_id even when the conversation has a recent inbound message', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-15T10:59:00+08:00'));
  const calls = installGateway([{ id: 'sent' }]);
  noteInboundMessage('acc', 'm-new', '2026-12-15T10:00:00+08:00', 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: null });
  assert.deepEqual(calls, [{ text: 'hi', msgId: null }]);
});

await test('an expired message id is not reused by a later send', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-15T11:00:00+08:00'));
  const calls = installGateway([{ id: 'a' }, { id: 'b' }]);
  noteInboundMessage('acc', 'm-old', '2026-12-15T09:59:00+08:00', 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'one', account: ACCOUNT, replyToId: 'm-old' });
  await sendText({ to: 'c2c:u1', text: 'two', account: ACCOUNT, replyToId: 'm-old' });
  assert.deepEqual(calls.map((c) => c.msgId), [null, null]);
});

await test('an unparsable inbound timestamp starts the window at arrival', async () => {
  vi.useFakeTimers();
  at(61);
  const calls = installGateway([{ id: 'a' }, { id: 'b' }]);
  noteInboundMessage('acc', 'm-odd', 'not a date', 'c2c', 'u1');
  at(91);
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm-odd' });
  at(122);
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm-odd' });
  assert.deepEqual(calls.map((c) => c.msgId), ['m-odd', null]);
});

await test('a numeric timestamp in seconds is read as seconds', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(START_PLUS_61_MIN);
  const calls = installGateway([{ id: 'sent' }]);
  noteInboundMessage('acc', 'm-sec', Math.floor(START_PLUS_61_MIN / 1000 - 61 * MINUTE / 1000), 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm-sec' });
  assert.equal(calls[0]?.msgId, null);
});

const START_PLUS_61_MIN = Date.parse('2026-12-15T11:01:00+08:00');

console.log('\n=== media path ===');

await test('a media send with a rejected msg_id is resent as a proactive message', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-media-'));
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(file, 'image');
  try {
    const calls: Array<string | null | undefined> = [];
    const responses: Array<Error | { id: string }> = [msgIdRejected(), { id: 'sent' }];
    registerGateway('acc', {
      async sendMedia(_target: unknown, _source: string, opts: { msgId?: string | null }) {
        calls.push(opts.msgId);
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next ?? { id: 'default' };
      },
    } as never);
    const result = await sendMedia({ to: 'c2c:u1', source: file, accountId: 'acc', replyToId: 'm1' });
    assert.deepEqual(result, { messageId: 'sent' });
    assert.deepEqual(calls, ['m1', null]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 注册只会发送语音和文件的替身网关，记录每次调用携带的 msg_id。
 * withMsgId：带 msg_id 的语音发送抛出的错误；always：每次语音发送都抛出的错误。
 */
function installVoiceGateway(failure: { withMsgId?: Error; always?: Error }): { voice: Array<string | null | undefined>; files: number } {
  const seen = { voice: [] as Array<string | null | undefined>, files: 0 };
  registerGateway('acc', {
    async sendVoice(_target: unknown, _source: unknown, opts: { msgId?: string | null }) {
      seen.voice.push(opts.msgId);
      if (opts.msgId && failure.withMsgId) throw failure.withMsgId;
      if (failure.always) throw failure.always;
      return { id: 'voice' };
    },
    async sendFile(_target: unknown, _source: unknown, _opts: unknown) {
      seen.files += 1;
      return { id: 'file' };
    },
  } as never);
  return seen;
}

console.log('\n=== voice path ===');

await test('a voice message rejected because of its msg_id is resent as a proactive message, not as a file', async () => {
  const seen = installVoiceGateway({ withMsgId: msgIdRejected() });
  const result = await sendMedia({ to: 'c2c:u1', source: 'data:audio/ogg;base64,YQ==', mediaKind: 'voice', accountId: 'acc', replyToId: 'm1' });
  assert.deepEqual(result, { messageId: 'voice' });
  assert.deepEqual(seen, { voice: ['m1', null], files: 0 });
});

await test('a voice message that fails for another reason falls back to a file', async () => {
  const seen = installVoiceGateway({ always: Object.assign(new Error('voice not supported'), { httpStatus: 400 }) });
  const result = await sendMedia({ to: 'c2c:u1', source: 'data:audio/ogg;base64,YQ==', mediaKind: 'voice', accountId: 'acc', replyToId: 'm1' });
  assert.deepEqual(result, { messageId: 'file', fallback: true });
  assert.deepEqual(seen, { voice: ['m1'], files: 1 });
});
