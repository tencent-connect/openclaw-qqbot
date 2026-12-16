/**
 * 机器人发出的消息写入本地记录时带上会话对方
 *
 * 覆盖：
 *   - 记录标记为机器人发的，并带会话类型和会话对方
 *   - 文本为空时用媒体类型标签代替
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { buildSentMessageRecord } from '../src/gateway/qqbot-gateway.js';

const BASE = { appId: 'app', senderName: 'bot' };
const TARGET = { scope: 'c2c', targetId: 'u1' };

test('记录标记为机器人发的，并带会话类型和会话对方', () => {
  const record = buildSentMessageRecord({
    msg: { id: 'm1', timestamp: '2026-12-16T18:00:00+08:00' },
    content: 'hi',
    target: TARGET,
    ...BASE,
  });

  assert.deepEqual(record, {
    messageId: 'm1',
    content: 'hi',
    senderId: 'app',
    senderName: 'bot',
    timestamp: '2026-12-16T18:00:00+08:00',
    isBot: true,
    scope: 'c2c',
    targetId: 'u1',
  });
});

test('文本为空时用媒体类型标签代替内容', () => {
  const record = buildSentMessageRecord({
    msg: { id: 'm2', timestamp: 0 },
    content: '',
    target: { scope: 'group', targetId: 'g1' },
    mediaKind: 'image',
    ...BASE,
  });

  assert.equal(record.content, '[图片]');
  assert.equal(record.scope, 'group');
  assert.equal(record.targetId, 'g1');
});

test('没有会话信息时会话类型记为空串；数字时间戳转成 ISO 字符串', () => {
  const record = buildSentMessageRecord({
    msg: { id: 'm3', timestamp: 0 },
    content: 'hi',
    target: { scope: '' },
    ...BASE,
  });

  assert.equal(record.scope, '');
  assert.equal(record.targetId, undefined);
  assert.equal(record.timestamp, '1970-01-01T00:00:00.000Z');
});
