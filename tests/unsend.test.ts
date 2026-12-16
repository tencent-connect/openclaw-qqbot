/**
 * 撤回消息
 *
 * 覆盖：
 *   - message 工具的 unsend 和 delete 动作都通过 SDK 撤回指定消息，失败时带上下文报错
 *   - 缺少消息 ID 或目标时不调用 SDK；接受 message_id 别名，to 优先于 target
 *   - 撤回前校验归属：用户发的消息、别的会话的消息被拒绝；本地没有记录时放行
 *   - 平台拒绝某个消息 ID 时补充原因
 *   - 其他动作被拒绝且不调用 SDK
 *
 * 这里用真实网关对象，只把最底层的 QQ SDK 调用替换成替身。
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert/strict';
import { afterEach, it as test, vi } from 'vitest';
import type { ResolvedQQBotAccount } from '../src/types.js';
import { qqbotPlugin } from '../src/channel.js';
import { registerGateway, unregisterGateway } from '../src/outbound/outbound-service.js';
import { QQBotGateway } from '../src/gateway/qqbot-gateway.js';

// 本地消息记录：按消息 ID 查找。用替身，避免读取真实的数据目录
const refIndexStore = vi.hoisted(() => {
  const byMessageId = new Map<string, Record<string, unknown>>();
  return { byMessageId, findByMessageId: (messageId: string) => byMessageId.get(messageId), set: () => undefined };
});
vi.mock('../src/features/ref-index-store.js', () => ({ getPersistedRefIndexStore: () => refIndexStore }));

const ACCOUNT_ID = 'default';
const ACCOUNT = {
  accountId: ACCOUNT_ID,
  appId: 'app',
  clientSecret: 'secret',
  config: {},
} as unknown as ResolvedQQBotAccount;
const CFG = { channels: { qqbot: { appId: 'app', clientSecret: 'secret' } } } as never;

/** SDK 层收到的撤回调用 */
type Call = {
  target: { scope: string; targetId: string };
  messageId: string;
};

/** 模拟一次 SDK 调用：按顺序弹出 responses 里的错误 */
async function settle(responses: Error[]): Promise<void> {
  const next = responses.shift();
  if (next) throw next;
}

function installGateway(account: ResolvedQQBotAccount = ACCOUNT, responses: Error[] = []): Call[] {
  const calls: Call[] = [];
  const gateway = new QQBotGateway(account);
  vi.spyOn(gateway.bot, 'recallMessage').mockImplementation(async (target, messageId) => {
    calls.push({ target, messageId });
    await settle(responses);
  });
  registerGateway(ACCOUNT_ID, gateway);
  return calls;
}

afterEach(() => {
  unregisterGateway(ACCOUNT_ID);
  refIndexStore.byMessageId.clear();
  vi.restoreAllMocks();
});

/** 以 message 工具的身份执行一个动作；插件没有声明动作处理函数时直接让用例失败 */
function runAction(action: string, params: Record<string, unknown>): Promise<unknown> {
  const handle = qqbotPlugin.actions?.handleAction;
  assert.ok(handle, 'the channel should declare actions.handleAction');
  return handle({ action, params, cfg: CFG, accountId: ACCOUNT_ID });
}

const RECALL_ACTIONS = ['unsend', 'delete'];

for (const action of RECALL_ACTIONS) {
  await test(`${action} recalls the message through the SDK and reports it`, async () => {
    const calls = installGateway();
    const result = (await runAction(action, { target: 'qqbot:c2c:u1', messageId: 'm1' })) as {
      details?: unknown;
    };

    assert.deepEqual(calls, [
      {
        target: { scope: 'c2c', targetId: 'u1' },
        messageId: 'm1',
      },
    ]);
    assert.deepEqual(result.details, { ok: true, unsent: 'm1' });
  });

  await test(`${action} without a message id fails without calling the SDK`, async () => {
    const calls = installGateway();

    await assert.rejects(() => runAction(action, { target: 'qqbot:c2c:u1' }), /messageId/);
    assert.deepEqual(calls, []);
  });

  await test(`${action} rejects a blank message id without calling the SDK`, async () => {
    const calls = installGateway();

    await assert.rejects(() => runAction(action, { target: 'qqbot:c2c:u1', messageId: '   ' }), /messageId/);
    assert.deepEqual(calls, []);
  });

  await test(`${action} accepts the snake_case alias message_id`, async () => {
    const calls = installGateway();

    await runAction(action, { target: 'qqbot:c2c:u1', message_id: 'm1' });

    assert.deepEqual(calls, [{ target: { scope: 'c2c', targetId: 'u1' }, messageId: 'm1' }]);
  });

  await test(`${action} prefers to over target`, async () => {
    const calls = installGateway();

    await runAction(action, { to: 'qqbot:group:g1', target: 'qqbot:c2c:u1', messageId: 'm1' });

    assert.deepEqual(calls, [{ target: { scope: 'group', targetId: 'g1' }, messageId: 'm1' }]);
  });

  await test(`${action} without a target fails without calling the SDK`, async () => {
    const calls = installGateway();

    await assert.rejects(() => runAction(action, { messageId: 'm1' }), /target/);
    assert.deepEqual(calls, []);
  });

  await test(`a failed ${action} is reported with the message id`, async () => {
    installGateway(ACCOUNT, [new Error('message not found')]);

    await assert.rejects(
      () => runAction(action, { to: 'qqbot:c2c:u1', messageId: 'm1' }),
      /failed to recall message m1: message not found/,
    );
  });

  await test(`${action} rejects a message a user sent without calling the SDK`, async () => {
    const calls = installGateway();
    refIndexStore.byMessageId.set('m-user', { messageId: 'm-user', senderId: 'u1', content: 'hi', timestamp: '' });

    await assert.rejects(
      () => runAction(action, { to: 'qqbot:c2c:u1', messageId: 'm-user' }),
      /m-user was sent by a user; qqbot can only unsend messages the bot itself sent/,
    );
    assert.deepEqual(calls, []);
  });

  await test(`${action} rejects a bot message from another conversation without calling the SDK`, async () => {
    const calls = installGateway();
    refIndexStore.byMessageId.set('m-other', { messageId: 'm-other', isBot: true, scope: 'c2c', targetId: 'u2' });

    await assert.rejects(() => runAction(action, { to: 'qqbot:c2c:u1', messageId: 'm-other' }), /another conversation/);
    assert.deepEqual(calls, []);
  });

  await test(`${action} recalls a bot message of the current conversation`, async () => {
    const calls = installGateway();
    refIndexStore.byMessageId.set('m-bot', { messageId: 'm-bot', isBot: true, scope: 'c2c', targetId: 'u1' });

    await runAction(action, { to: 'qqbot:c2c:u1', messageId: 'm-bot' });

    assert.deepEqual(calls, [{ target: { scope: 'c2c', targetId: 'u1' }, messageId: 'm-bot' }]);
  });

  await test(`${action} explains it when QQ rejects the message id`, async () => {
    installGateway(ACCOUNT, [new Error('API Error [/v2/users/u1/messages/m1]: 请求参数msgid无效')]);

    await assert.rejects(
      () => runAction(action, { to: 'qqbot:c2c:u1', messageId: 'm1' }),
      /failed to recall message m1: .*请求参数msgid无效.*not a message the bot itself sent/,
    );
  });
}

await test('an unsupported action is rejected without calling the SDK', async () => {
  const calls = installGateway();

  await assert.rejects(() => runAction('edit', { to: 'qqbot:c2c:u1', messageId: 'm1' }), /"edit"/);
  assert.deepEqual(calls, []);
});

await test('the plugin only supports the actions it handles', () => {
  const supports = qqbotPlugin.actions?.supportsAction;
  assert.ok(supports);
  // send 由宿主直接走出站层，不经过 handleAction
  assert.equal(supports({ action: 'send' } as never), false);
  assert.equal(supports({ action: 'unsend' } as never), true);
  assert.equal(supports({ action: 'delete' } as never), true);
  assert.equal(supports({ action: 'edit' } as never), false);
});
