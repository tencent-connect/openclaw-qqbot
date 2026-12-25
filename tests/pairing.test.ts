/**
 * 配对相关：/bot-pairing 审批指引 + access-control 配对存储匹配。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test, vi } from 'vitest';
import { botPairing } from '../src/commands/bot-pairing.js';
import { dynamicAccessControl } from '../src/middleware/access-control.js';

const { getPairingApiMock } = vi.hoisted(() => ({ getPairingApiMock: vi.fn() }));
vi.mock('../src/adapter/pairing.js', () => ({ getPairingApi: getPairingApiMock }));

function pairingContext(args: string[]): never {
  return {
    command: { args },
    state: { policy: {} },
    message: { senderId: 'ADMIN' },
  } as never;
}

test('缺少配对码时返回用法', async () => {
  const command = botPairing();
  assert.match(String(await command.handler(pairingContext(['approve']))), /用法/);
});

test('approve 返回宿主机器上执行的审批命令', async () => {
  const command = botPairing();
  const reply = String(await command.handler(pairingContext(['approve', '4353nwp9'])));

  assert.match(reply, /OpenClaw 宿主机器/);
  assert.match(reply, /openclaw pairing approve qqbot 4353NWP9/);
  assert.match(reply, /1 小时/);
});

// ── access-control 配对存储匹配 ──

const OWNER = 'E4F5A6B7C8D9012345678901ABCDEF01';

function mockPairingApi(storeIds: string[]) {
  const issueChallenge = vi.fn(async () => ({ code: '4353NWP9' }));
  const buildReply = vi.fn(({ code }: { code: string }) => `reply:${code}`);
  getPairingApiMock.mockReturnValue({
    readAllowFromStore: vi.fn(async () => storeIds),
    issueChallenge,
    buildReply,
  });
  return { issueChallenge, buildReply };
}

async function runPairingAccess(): Promise<{ next: number; stopped?: string; sent: string[] }> {
  const result = { next: 0, stopped: undefined as string | undefined, sent: [] as string[] };
  const ctx = {
    message: { kind: 'c2c', senderId: OWNER },
    state: { policy: { c2cMode: 'pairing', allowFrom: [] } },
    stop: (reason: string) => { result.stopped = reason; },
    bot: { sendText: async (_target: unknown, text: string) => { result.sent.push(text); } },
  };
  const middleware = dynamicAccessControl({
    accountId: 'default',
    getRuntime: () => { throw new Error('unexpected runtime access'); },
  });
  await middleware(ctx as never, async () => { result.next++; });
  return result;
}

test('配对存储条目大小写或前缀不一致时仍放行', async () => {
  const api = mockPairingApi([` qqbot:${OWNER.toLowerCase()} `]);
  const result = await runPairingAccess();

  assert.equal(result.next, 1);
  assert.equal(result.stopped, undefined);
  assert.equal(result.sent.length, 0);
  assert.equal(api.issueChallenge.mock.calls.length, 0);
});

test('配对存储包含通配符时放行聊天', async () => {
  const api = mockPairingApi(['*']);
  const result = await runPairingAccess();

  assert.equal(result.next, 1);
  assert.equal(api.issueChallenge.mock.calls.length, 0);
});

test('配对存储未命中时发起挑战并发送宿主配对回复', async () => {
  const api = mockPairingApi(['OTHER_OPENID']);
  const result = await runPairingAccess();

  assert.equal(result.next, 0);
  assert.equal(result.stopped, 'access:pairing_required');
  assert.equal(api.issueChallenge.mock.calls.length, 1);
  assert.deepEqual(result.sent, ['reply:4353NWP9']);
});
