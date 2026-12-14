/**
 * 出站目标解析：宿主的目标解析约定
 *
 * 覆盖：
 *   - inferTargetChatType：只有明确的私聊形式才返回 direct（宿主向主人隐式投递的前提）
 *   - resolveDirectDeliveryTarget：把私聊会话的 peerId 还原为 QQ Bot 发送目标
 *   - user: 前缀兼容：宿主包装的 user:c2c:<openid> 能被识别和解析
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { it } from 'vitest';
import {
  inferTargetChatType,
  isQQBotTarget,
  normalizeTarget,
  parseTarget,
  resolveDirectDeliveryTarget,
} from '../src/outbound/target.js';

const OPENID = 'ABCDEF0123456789abcdef0123456789';
const UUID = 'ABCDEF01-2345-6789-abcd-ef0123456789';

// ── inferTargetChatType ───────────────────────────────────

it('私聊形式返回 direct', () => {
  assert.equal(inferTargetChatType({ to: `c2c:${OPENID}` }), 'direct');
  assert.equal(inferTargetChatType({ to: `qqbot:c2c:${OPENID}` }), 'direct');
  assert.equal(inferTargetChatType({ to: `user:c2c:${OPENID}` }), 'direct');
  assert.equal(inferTargetChatType({ to: OPENID }), 'direct');
  assert.equal(inferTargetChatType({ to: UUID.toLowerCase() }), 'direct');
});

it('群和频道形式不返回 direct', () => {
  assert.equal(inferTargetChatType({ to: 'group:group-openid-1' }), 'group');
  assert.equal(inferTargetChatType({ to: 'qqbot:group:group-openid-1' }), 'group');
  assert.equal(inferTargetChatType({ to: 'channel:123' }), 'channel');
});

it('无法识别的形式不返回值', () => {
  assert.equal(inferTargetChatType({ to: 'owner' }), undefined);
  assert.equal(inferTargetChatType({ to: 'last' }), undefined);
  assert.equal(inferTargetChatType({ to: '' }), undefined);
  assert.equal(inferTargetChatType({ to: 'c2c:' }), undefined);
  assert.equal(inferTargetChatType({ to: 'user:group-openid-1' }), undefined);
});

// ── resolveDirectDeliveryTarget ───────────────────────────

it('私聊会话的 peerId 还原为 qqbot:c2c:<openid>', () => {
  assert.deepEqual(resolveDirectDeliveryTarget({ conversationId: `c2c:${OPENID}` }), {
    to: `qqbot:c2c:${OPENID}`,
  });
  assert.deepEqual(resolveDirectDeliveryTarget({ conversationId: OPENID }), { to: `qqbot:c2c:${OPENID}` });
  assert.deepEqual(resolveDirectDeliveryTarget({ conversationId: `user:c2c:${OPENID}` }), {
    to: `qqbot:c2c:${OPENID}`,
  });
});

it('不是私聊会话时返回 null，交回宿主处理', () => {
  assert.equal(resolveDirectDeliveryTarget({ conversationId: 'group:group-openid-1' }), null);
  assert.equal(resolveDirectDeliveryTarget({ conversationId: 'not-a-peer' }), null);
});

// ── user: 前缀兼容 ────────────────────────────────────────

it('宿主包装的 user:c2c:<openid> 被识别为本通道目标并规范化', () => {
  assert.equal(isQQBotTarget(`user:c2c:${OPENID}`), true);
  assert.equal(normalizeTarget(`user:c2c:${OPENID}`), `qqbot:c2c:${OPENID}`);
  assert.deepEqual(parseTarget(`user:c2c:${OPENID}`), { scope: 'c2c', targetId: OPENID });
});

it('user: 前缀不改变其他形式的解析结果', () => {
  assert.equal(normalizeTarget(`qqbot:c2c:${OPENID}`), `qqbot:c2c:${OPENID}`);
  assert.equal(normalizeTarget(`c2c:${OPENID}`), `qqbot:c2c:${OPENID}`);
  assert.equal(normalizeTarget(OPENID), `qqbot:c2c:${OPENID}`);
  assert.equal(normalizeTarget('qqbot:group:group-openid-1'), 'qqbot:group:group-openid-1');
  assert.equal(normalizeTarget('qqbot:channel:123'), 'qqbot:channel:123');
  assert.deepEqual(parseTarget('qqbot:group:group-openid-1'), { scope: 'group', targetId: 'group-openid-1' });
});

it('user: 后面不是 QQ Bot 目标形式时仍被拒绝', () => {
  assert.equal(isQQBotTarget('user:whatever'), false);
  assert.equal(isQQBotTarget('user:group-openid-1'), false);
  assert.equal(normalizeTarget('user:whatever'), undefined);
  assert.equal(normalizeTarget('not-a-target'), undefined);
});

// ── 插件声明 ──────────────────────────────────────────────

it('插件在 messaging 里向宿主声明了这两个约定', () => {
  const source = readFileSync(new URL('../src/channel.ts', import.meta.url), 'utf8');
  const messaging = source.slice(source.indexOf('  messaging: {'), source.indexOf('  // ── 出站 ──'));

  assert.match(messaging, /inferTargetChatType,?\s*\n/);
  assert.match(messaging, /resolveDeliveryTarget:\s*resolveDirectDeliveryTarget/);
});
