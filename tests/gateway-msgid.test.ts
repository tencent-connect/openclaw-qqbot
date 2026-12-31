/**
 * 网关发送时的 msg_id：由出站层决定，未指定时借用该会话最近一条仍可用于被动回复的入站消息。
 * 平台拒绝后重发的那一次明确不带 msg_id。
 * 这里用真实网关对象，走完“出站服务 → 网关 → QQ SDK”的完整路径。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { ApiError } from '@tencent-connect/qqbot-nodejs';
import { afterEach, it as test, vi } from 'vitest';
import type { ResolvedQQBotAccount } from '../src/types.js';
import { registerGateway, sendText, unregisterGateway } from '../src/outbound/outbound-service.js';
import { noteInboundMessage } from '../src/outbound/passive-msgid.js';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';

const ACCOUNT = { accountId: 'acc', appId: 'app', clientSecret: 'secret', config: {} } as unknown as ResolvedQQBotAccount;
const MINUTE = 60_000;
const START = Date.parse('2026-12-15T10:00:00+08:00');

type Call = { text: string; msgId: string | undefined };

/** 注册真实网关，只把最底层的 QQ SDK 发送替换成按序返回 responses 的替身 */
function installGateway(responses: Array<Error | { id: string }>): Call[] {
  const calls: Call[] = [];
  const gateway = new QQBotGateway(ACCOUNT);
  vi.spyOn(gateway.bot, 'sendText').mockImplementation(async (target, text) => {
    calls.push({ text, msgId: (target as { msgId?: string }).msgId });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { id: next?.id ?? 'default', timestamp: '' } as never;
  });
  registerGateway('acc', gateway);
  return calls;
}

/** 把系统时间设为 START 之后第 minutes 分钟 */
function at(minutes: number): void {
  vi.setSystemTime(START + minutes * MINUTE);
}

function msgIdRejected(): Error {
  return Object.assign(new Error('msg_id invalid or unauthorized'), { httpStatus: 400 });
}

function inboundNow(): void {
  noteInboundMessage('acc', 'm1', new Date().toISOString(), 'c2c', 'u1');
}

afterEach(() => {
  unregisterGateway('acc');
  unregisterGateway('acc-2');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

console.log('\n=== message id on gateway sends ===');

await test('a send without a message id attaches the latest usable one of the conversation', async () => {
  vi.useFakeTimers();
  at(30);
  const calls = installGateway([]);
  noteInboundMessage('acc', 'm1', '2026-12-15T10:00:00+08:00', 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'one', account: ACCOUNT });
  await sendText({ to: 'group:g1', text: 'two', account: ACCOUNT });
  await sendText({ to: 'c2c:u1', text: 'three', account: ACCOUNT, replyToId: 'explicit' });
  assert.deepEqual(calls, [
    { text: 'one', msgId: 'm1' },
    { text: 'two', msgId: undefined },
    { text: 'three', msgId: 'explicit' },
  ]);
});

console.log('\n=== window ===');

await test('a group message can be answered passively for the whole 1 hour window', async () => {
  vi.useFakeTimers();
  at(50);
  const calls = installGateway([]);
  noteInboundMessage('acc', 'm1', '2026-12-15T10:00:00+08:00', 'group', 'g1');
  await sendText({ to: 'group:g1', text: 'inside', account: ACCOUNT });
  at(61);
  await sendText({ to: 'group:g1', text: 'outside', account: ACCOUNT });
  assert.deepEqual(calls.map((c) => c.msgId), ['m1', undefined]);
});

console.log('\n=== unusable message ids ===');

await test('a message id rejected by the platform is not attached to later sends either', async () => {
  const calls = installGateway([msgIdRejected(), { id: 'a' }, { id: 'b' }]);
  inboundNow();
  await sendText({ to: 'c2c:u1', text: 'one', account: ACCOUNT, replyToId: 'm1' });
  await sendText({ to: 'c2c:u1', text: 'two', account: ACCOUNT });
  assert.deepEqual(calls.map((c) => c.msgId), ['m1', undefined, undefined]);
});

await test('the reply limit applies to sends without a message id as well', async () => {
  const calls = installGateway([]);
  inboundNow();
  for (let i = 0; i < 5; i += 1) {
    await sendText({ to: 'c2c:u1', text: `t${i}`, account: ACCOUNT });
  }
  assert.deepEqual(calls.map((c) => c.msgId), ['m1', 'm1', 'm1', 'm1', undefined]);
});

await test('a borrowed message id rejected by the platform is retried without one and not borrowed again', async () => {
  const calls = installGateway([msgIdRejected(), { id: 'a' }, { id: 'b' }]);
  inboundNow();
  await sendText({ to: 'c2c:u1', text: 'one', account: ACCOUNT });
  await sendText({ to: 'c2c:u1', text: 'two', account: ACCOUNT });
  assert.deepEqual(calls.map((c) => c.msgId), ['m1', undefined, undefined]);
});

await test('the retry after a rejected id never borrows another one', async () => {
  const calls = installGateway([msgIdRejected(), { id: 'a' }]);
  // 指定的是一分钟前的 m-old，此后会话又来了更新的 m1
  noteInboundMessage('acc', 'm-old', new Date(Date.now() - MINUTE).toISOString(), 'c2c', 'u1');
  inboundNow();
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT, replyToId: 'm-old' });
  assert.deepEqual(calls.map((c) => c.msgId), ['m-old', undefined]);
});

await test('QQ Chinese msg_id rejection retries the completion once without the rejected id', async () => {
  const error = new ApiError('API Error', 400, '/v2/users/u1/messages', undefined, '请求参数msg_id无效或越权');
  const calls = installGateway([error, { id: 'sent' }, { id: 'next' }]);
  inboundNow();
  const result = await sendText({ to: 'c2c:u1', text: 'done', account: ACCOUNT, replyToId: 'm1' });
  assert.deepEqual(result, { messageId: 'sent' });
  await sendText({ to: 'c2c:u1', text: 'later', account: ACCOUNT });
  assert.deepEqual(calls, [
    { text: 'done', msgId: 'm1' },
    { text: 'done', msgId: undefined },
    { text: 'later', msgId: undefined },
  ]);
});

await test('an unrelated rejection or uncertain response must not repeat the send', async () => {
  for (const [status, detail] of [
    [400, '请求参数msg_id格式错误，openid无效或越权'],
    [400, '请求参数event_msg_id无效或越权'],
    [500, '请求参数msg_id无效或越权'],
  ] as const) {
    const calls = installGateway([new ApiError(detail, status, '/v2/users/u1/messages')]);
    const result = await sendText({ to: 'c2c:u1', text: 'done', account: ACCOUNT, replyToId: 'm1' });
    assert.equal(result.error, detail);
    assert.equal(calls.length, 1);
  }
});

await test('inbound messages of another account are not used', async () => {
  const calls = installGateway([]);
  noteInboundMessage('acc-2', 'm1', new Date().toISOString(), 'c2c', 'u1');
  await sendText({ to: 'c2c:u1', text: 'hi', account: ACCOUNT });
  assert.deepEqual(calls.map((c) => c.msgId), [undefined]);
});
