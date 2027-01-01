import assert from 'node:assert/strict';
import { buildChannelOutboundSessionRoute, type OpenClawConfig } from 'openclaw/plugin-sdk/core';
import { it } from 'vitest';
import { resolveAgentRoute } from 'openclaw/plugin-sdk/routing';
import { qqbotPlugin } from '../src/channel.js';

const id = 'ABCDEF0123456789abcdef0123456789';
const base = { channel: 'qqbot', agentId: 'main', accountId: 'work' };
const cfg = { session: { dmScope: 'per-account-channel-peer' as const } };

async function route(target: string, accountId = base.accountId, config: OpenClawConfig = cfg) {
  const resolve = qqbotPlugin.messaging?.resolveOutboundSessionRoute;
  assert.ok(resolve);
  return resolve({ ...base, cfg: config, target, accountId });
}

it('uses the inbound peer for direct sends and keeps the QQ address for delivery', async () => {
  const peer = { kind: 'direct' as const, id };
  const inbound = resolveAgentRoute({ ...base, cfg, peer });
  // Older hosts build the same key but do not expose the exact-recipient flag.
  const address = `qqbot:c2c:${id}`;
  const expected = buildChannelOutboundSessionRoute({
    ...base, cfg, peer, chatType: 'direct', recipientSessionExact: true, from: address, to: address,
  });
  for (const target of [id, `c2c:${id}`, `qqbot:c2c:${id}`, `user:c2c:${id}`]) {
    const result = await route(target);
    assert.equal(result?.sessionKey, inbound.sessionKey);
    assert.deepEqual(result?.peer, peer);
    assert.equal(result?.chatType, 'direct');
    assert.equal(result?.to, `qqbot:c2c:${id}`);
    assert.equal(result?.from, result?.to);
    assert.equal(result?.recipientSessionExact, expected.recipientSessionExact);
  }
  assert.notEqual((await route(id, 'other'))?.sessionKey, inbound.sessionKey);
  assert.equal((await route(id, 'work', {}))?.sessionKey, resolveAgentRoute({ ...base, cfg: {}, peer }).sessionKey);
});

it('keeps group deliveries distinct from a DM with the same id', async () => {
  const peer = { kind: 'group' as const, id };
  const group = await route(`qqbot:group:${id}`);
  assert.deepEqual(group?.peer, peer);
  assert.equal(group?.chatType, 'group');
  assert.equal(group?.sessionKey, resolveAgentRoute({ ...base, cfg, peer }).sessionKey);
  assert.notEqual(group?.sessionKey, (await route(id))?.sessionKey);
  assert.equal(group?.to, `qqbot:group:${id}`);
});

it('does not claim an exact conversation for an unsupported or malformed address', async () => {
  for (const target of ['', 'owner', 'c2c:', 'qqbot:group:', 'channel:123', 'c2c:group:x', 'group:  ']) {
    assert.equal(await route(target), null);
  }
});
