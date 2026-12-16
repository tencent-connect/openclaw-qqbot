/**
 * 撤回前的归属校验
 *
 * 覆盖：
 *   - 本地记录是用户发的消息：拒绝
 *   - 本地记录是机器人发的，但属于别的会话：拒绝
 *   - 本地记录是机器人发的，属于当前会话或会话未知：通过
 *   - 本地没有记录：通过，交给平台判断
 *   - 平台报错的转述
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { checkRecallOwnership, describeRecallFailure } from '../src/features/recall-target.js';

const CONVERSATION = { scope: 'c2c', targetId: 'u1' };
const BOT_ENTRY = { messageId: 'm1', senderId: 'app', content: 'hi', timestamp: '', isBot: true, ...CONVERSATION };

const CASES: Array<{ name: string; entry: Record<string, unknown> | undefined; allowed: boolean; reason?: RegExp }> = [
  { name: '用户发的消息', entry: { messageId: 'm1', senderId: 'u1', content: 'hi', timestamp: '' }, allowed: false, reason: /sent by a user/ },
  { name: '机器人发的，属于别的会话', entry: { ...BOT_ENTRY, targetId: 'u2' }, allowed: false, reason: /another conversation/ },
  { name: '机器人发的，会话类型不同', entry: { ...BOT_ENTRY, scope: 'group' }, allowed: false, reason: /another conversation/ },
  { name: '机器人发的，属于当前会话', entry: BOT_ENTRY, allowed: true },
  { name: '机器人发的，旧记录没有会话信息', entry: { ...BOT_ENTRY, targetId: undefined }, allowed: true },
  { name: '机器人发的，只有会话类型', entry: { ...BOT_ENTRY, targetId: undefined, scope: 'c2c' }, allowed: true },
  { name: '机器人发的，只有会话类型且与当前会话不同', entry: { ...BOT_ENTRY, targetId: undefined, scope: 'group' }, allowed: false, reason: /another conversation/ },
  { name: '机器人发的，只有会话对方', entry: { ...BOT_ENTRY, scope: undefined }, allowed: true },
  { name: '机器人发的，只有会话对方且与当前会话不同', entry: { ...BOT_ENTRY, scope: undefined, targetId: 'u2' }, allowed: false, reason: /another conversation/ },
  { name: '机器人发的，会话信息是空串', entry: { ...BOT_ENTRY, scope: '', targetId: '' }, allowed: true },
  { name: '记录没有是否机器人发的标记', entry: { ...BOT_ENTRY, isBot: undefined }, allowed: false, reason: /sent by a user/ },
  { name: '本地没有记录', entry: undefined, allowed: true },
];

for (const testCase of CASES) {
  test(`归属校验：${testCase.name}`, () => {
    const decision = checkRecallOwnership({ record: testCase.entry, conversation: CONVERSATION });

    assert.equal(decision.allowed, testCase.allowed, JSON.stringify(decision));
    if (testCase.reason) {
      assert.ok(!decision.allowed, JSON.stringify(decision));
      assert.match(decision.reason, testCase.reason);
    }
  });
}

test('平台报“msgid 无效”时补充原因', () => {
  const hint = describeRecallFailure('API Error [/v2/users/u1/messages/m1]: 请求参数msgid无效');

  assert.match(hint ?? '', /not a message the bot itself sent/);
});

test('平台报“超出撤回时限”时不额外补充', () => {
  assert.equal(describeRecallFailure('API Error [/v2/users/u1/messages/m1]: 已经超出消息撤回时限'), undefined);
  assert.equal(describeRecallFailure('出站超时: recallMessage'), undefined);
});
