/**
 * 被动回复窗口：c2c 和群聊共用，默认 1 小时，从收到入站消息的时间起算。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { afterEach, it as test, vi } from 'vitest';
import { ReplyLimiter } from '../src/outbound/reply-limiter.js';

const MINUTE = 60_000;
const START = Date.parse('2026-12-15T10:00:00+08:00');

afterEach(() => {
  vi.useRealTimers();
});

function at(minutes: number): void {
  vi.setSystemTime(START + minutes * MINUTE);
}

console.log('\n=== window ===');

await test('the default window is 1 hour', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.record('m1');
  at(59);
  assert.equal(limiter.checkLimit('m1').allowed, true);
  at(61);
  const expired = limiter.checkLimit('m1');
  assert.deepEqual(
    { fallback: expired.shouldFallbackToProactive, reason: expired.fallbackReason },
    { fallback: true, reason: 'expired' },
  );
});

await test('the window counts from the inbound message time, not the first reply', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.observeInbound('m1', START);
  at(61);
  limiter.record('m1');
  assert.equal(limiter.checkLimit('m1').fallbackReason, 'expired');
});

await test('later replies do not extend the window', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.record('m1');
  at(50);
  limiter.record('m1');
  at(61);
  assert.equal(limiter.checkLimit('m1').fallbackReason, 'expired');
});

await test('an expired message stays expired on later checks', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.record('m1');
  at(61);
  assert.equal(limiter.checkLimit('m1').fallbackReason, 'expired');
  assert.equal(limiter.checkLimit('m1').fallbackReason, 'expired');
});

console.log('\n=== limit ===');

await test('the per-message reply limit still applies inside the window', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  for (let i = 0; i < 4; i += 1) limiter.record('m1');
  assert.deepEqual(
    { fallback: limiter.checkLimit('m1').shouldFallbackToProactive, reason: limiter.checkLimit('m1').fallbackReason },
    { fallback: true, reason: 'limit_exceeded' },
  );
});

console.log('\n=== invalid msg_id ===');

await test('a message id rejected by the platform is no longer used for passive replies', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.record('m1');
  limiter.markInvalid('m1');
  at(1);
  assert.equal(limiter.checkLimit('m1').fallbackReason, 'invalid');
});

await test('a rejected id that was not tracked yet is refused as well', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.markInvalid('m9');
  assert.equal(limiter.checkLimit('m9').fallbackReason, 'invalid');
});

await test('a rejected id still expires once the window has passed', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.markInvalid('m9');
  at(61);
  assert.equal(limiter.checkLimit('m9').fallbackReason, 'expired');
});

await test('the least recently used message is evicted first', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter({ maxTrackedMessages: 2 });
  limiter.record('a');
  limiter.record('b');
  // 访问 a 之后，最久未用的是 b
  limiter.checkLimit('a');
  limiter.record('c');
  // b 被淘汰，再查时视为新消息，剩余次数是完整的
  assert.equal(limiter.checkLimit('b').remaining, 4);
  // a 被保留，已用掉一次
  assert.equal(limiter.checkLimit('a').remaining, 3);
});

console.log('\n=== latest inbound message per target ===');

await test('each target remembers its latest inbound message', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.observeInbound('m1', START, 'c2c:u1');
  at(30);
  limiter.observeInbound('m2', START + 30 * MINUTE, 'c2c:u1');
  assert.equal(limiter.latestInbound('c2c:u1'), 'm2');
  assert.equal(limiter.latestInbound('group:g1'), undefined);
});

await test('a target whose message record was evicted has no message id to offer', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter({ maxTrackedMessages: 1 });
  limiter.observeInbound('m1', START, 'c2c:u1');
  limiter.observeInbound('m2', START, 'group:g1');
  assert.equal(limiter.latestInbound('c2c:u1'), undefined);
  assert.equal(limiter.latestInbound('group:g1'), 'm2');
});

await test('observing a known message again keeps its original arrival time', () => {
  vi.useFakeTimers();
  at(0);
  const limiter = new ReplyLimiter();
  limiter.observeInbound('m1', START, 'c2c:u1');
  at(40);
  limiter.observeInbound('m1', START + 40 * MINUTE, 'c2c:u1');
  at(61);
  assert.equal(limiter.checkLimit('m1').fallbackReason, 'expired');
});
