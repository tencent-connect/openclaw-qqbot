/**
 * P1 加固测试
 *
 *   - 11.  access-control：allowlist + 空名单拒绝；策略兜底值与注入器一致
 *   - 11a. 群配置交互回调鉴权
 *   - 审批按钮回调：操作者鉴权、按钮数据解析（approvalId 自带冒号）
 *
 * 运行方式:  node_modules/.bin/jiti tests/p1-hardening.test.ts
 */

import assert from 'node:assert';
import { APPROVALS_DISABLED_SENTINEL, isAdminAuthorized, isPolicyAdmin } from '../src/auth/admin-allowlist.js';
import { dynamicAccessControl } from '../src/middleware/access-control.js';
import { createPolicyInjector } from '../src/middleware/policy-injector.js';
import { handleApprovalButton, handleConfigUpdate, handleInteraction } from '../src/gateway/event-handlers.js';
import { registerApprovalHandler, unregisterApprovalHandler } from '../src/features/approval-handler.js';
import type { ResolvedQQBotAccount } from '../src/types.js';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

async function run(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  ✅ ${name}`);
    passed++;
  } catch (e: any) {
    console.log(`  ❌ ${name}`);
    console.log(`     ${e.message}`);
    failed++;
    failedTests.push(name);
  }
}

function group(title: string): void {
  console.log(`\n=== ${title} ===`);
}

const OWNER = 'E4F5A6B7C8D9012345678901ABCDEF01';
const OTHER = 'E4F5A6B7C8D9012345678901ABCDEF02';
const GROUP = 'G1';
const SENTINEL = APPROVALS_DISABLED_SENTINEL;
const APPROVAL_ID = 'exec:11111111-2222-3333-4444-555555555555';

/** 不产生输出的 logger（审批 / 群配置路径会写 info / warn / error） */
const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function account(allowFrom?: string[]): ResolvedQQBotAccount {
  return { accountId: 'default', appId: '1', config: { allowFrom } } as unknown as ResolvedQQBotAccount;
}

// ======================================================================
//  1. access-control
// ======================================================================
group('1. access-control：私聊 allowlist + 空名单');

interface AccessResult { stopped?: string; next: number }

async function access(policy: Record<string, unknown>, msg: Record<string, unknown>): Promise<AccessResult> {
  const result: AccessResult = { next: 0 };
  const ctx = { message: msg, state: { policy }, stop: (reason: string) => { result.stopped = reason; } };
  const middleware = dynamicAccessControl({
    accountId: 'default',
    getRuntime: () => { throw new Error('unexpected runtime access'); },
  });
  await middleware(ctx as any, async () => { result.next++; });
  return result;
}

await run('allowlist + 空名单 → 拒绝（原为放行）', async () => {
  const r = await access({ c2cMode: 'allowlist', allowFrom: [] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:empty_allowlist');
});

await run('allowlist + allowFrom 缺失 → 拒绝', async () => {
  const r = await access({ c2cMode: 'allowlist' }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:empty_allowlist');
});

await run('allowlist + 名单命中 → 放行', async () => {
  const r = await access({ c2cMode: 'allowlist', allowFrom: [OWNER] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 1);
  assert.strictEqual(r.stopped, undefined);
});

await run('allowlist + 名单未命中 → 拒绝', async () => {
  const r = await access({ c2cMode: 'allowlist', allowFrom: [OWNER] }, { kind: 'c2c', senderId: OTHER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:not_allowlisted');
});

await run('名单大小写与空白差异不影响匹配', async () => {
  const r = await access(
    { c2cMode: 'allowlist', allowFrom: [` ${OWNER.toLowerCase()} `] },
    { kind: 'c2c', senderId: OWNER },
  );
  assert.strictEqual(r.next, 1);
});

await run('dmPolicy 缺失 → 兜底 allowlist，空名单拒绝', async () => {
  const r = await access({ allowFrom: [] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:empty_allowlist');
});

await run('dmPolicy=open → 放行（空名单不拦聊天）', async () => {
  const r = await access({ c2cMode: 'open', allowFrom: [] }, { kind: 'c2c', senderId: OTHER });
  assert.strictEqual(r.next, 1);
});

await run('dmPolicy=disabled → 拒绝', async () => {
  const r = await access({ c2cMode: 'disabled', allowFrom: [OWNER] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:policy_disabled');
});

await run('"*" 只放开聊天，不构成管理授权', async () => {
  const r = await access({ c2cMode: 'allowlist', allowFrom: ['*'] }, { kind: 'c2c', senderId: OTHER });
  assert.strictEqual(r.next, 1);
  assert.strictEqual(isAdminAuthorized(['*'], OTHER), false);
});

await run('仅 sentinel + allowlist → 拒绝', async () => {
  const r = await access({ c2cMode: 'allowlist', allowFrom: [SENTINEL] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:not_allowlisted');
});

await run('senderId 缺失 → 不放行', async () => {
  const r = await access({ c2cMode: 'allowlist', allowFrom: [OWNER] }, { kind: 'c2c' });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:not_allowlisted');
});

await run('名单不是数组（如误写成字符串）→ 拒绝，不做子串匹配', async () => {
  // 旧实现把字符串当数组用 .includes，会按子串匹配误放行
  const r = await access({ c2cMode: 'allowlist', allowFrom: OWNER }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:empty_allowlist');
});

await run('名单带 qqbot: 前缀 / 条目为空白 → 归一化后匹配 / 视为空', async () => {
  const prefixed = await access({ c2cMode: 'allowlist', allowFrom: [`qqbot:${OWNER.toLowerCase()}`] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(prefixed.next, 1);
  const blank = await access({ c2cMode: 'allowlist', allowFrom: ['  ', ''] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(blank.next, 0);
  assert.strictEqual(blank.stopped, 'access:empty_allowlist');
});

await run('pairing + 空名单 → 进入配对流程而不是放行（原为任何人可聊）', async () => {
  const r = await access({ c2cMode: 'pairing', allowFrom: [] }, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(r.next, 0);
  assert.ok(String(r.stopped).startsWith('access:pairing'), `stopped=${r.stopped}`);
});

await run('pairing + 无发送者身份 → 直接拒绝，不发起配对', async () => {
  const r = await access({ c2cMode: 'pairing', allowFrom: [] }, { kind: 'c2c' });
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:missing_sender');
});

group('1b. access-control：群策略');

await run('groupPolicy 缺失 → 兜底 open，空名单照常放行（群默认不变）', async () => {
  const r = await access({ groupAllowFrom: [] }, { kind: 'group', senderId: OWNER, groupOpenid: GROUP });
  assert.strictEqual(r.next, 1);
  assert.strictEqual(r.stopped, undefined);
});

await run('group allowlist + 空名单 → 拒绝', async () => {
  const r = await access(
    { groupMode: 'allowlist', groupAllowFrom: [] },
    { kind: 'group', senderId: OWNER, groupOpenid: GROUP },
  );
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:empty_allowlist');
});

await run('group allowlist + 群名单命中 → 放行', async () => {
  const r = await access(
    { groupMode: 'allowlist', groupAllowFrom: [GROUP] },
    { kind: 'group', senderId: OTHER, groupOpenid: GROUP },
  );
  assert.strictEqual(r.next, 1);
});

await run('group allowlist + 群名单未命中 → 拒绝', async () => {
  const r = await access(
    { groupMode: 'allowlist', groupAllowFrom: [GROUP] },
    { kind: 'group', senderId: OWNER, groupOpenid: 'G2' },
  );
  assert.strictEqual(r.next, 0);
  assert.strictEqual(r.stopped, 'access:not_allowlisted');
});

group('1c. policy-injector 兜底值与 access-control 一致');

await run('未配置策略 → 私聊 allowlist / 群 open', async () => {
  const acc = { accountId: 'default', appId: '1', config: {} } as unknown as ResolvedQQBotAccount;
  const c2cCtx = { message: { kind: 'c2c' }, state: {} } as any;
  await createPolicyInjector(acc)(c2cCtx, async () => {});
  assert.strictEqual(c2cCtx.state.policy.c2cMode, 'allowlist');
  assert.strictEqual(c2cCtx.state.policy.groupMode, 'open');

  // 注入后直接交给 access-control：私聊默认 allowlist + 空名单 → 拒绝；群默认 open → 放行
  const c2c = await access(c2cCtx.state.policy, { kind: 'c2c', senderId: OWNER });
  assert.strictEqual(c2c.next, 0);
  const grp = await access(c2cCtx.state.policy, { kind: 'group', senderId: OWNER, groupOpenid: GROUP });
  assert.strictEqual(grp.next, 1);
});

await run('显式群策略原样注入', async () => {
  const acc = { accountId: 'default', appId: '1', config: { groupPolicy: 'allowlist' } } as unknown as ResolvedQQBotAccount;
  const ctx = { message: { kind: 'group', groupOpenid: GROUP }, state: {} } as any;
  await createPolicyInjector(acc)(ctx, async () => {});
  assert.strictEqual(ctx.state.policy.groupMode, 'allowlist');
});

await run('未配 groupPolicy 但配了 groupAllowFrom → 仍按名单生效（旧行为不变）', async () => {
  // 旧版注入器对未配置的群策略按 allowlist 处理，群名单非空即生效；升级后不能丢
  const acc = { accountId: 'default', appId: '1', config: { groupAllowFrom: [GROUP] } } as unknown as ResolvedQQBotAccount;
  const ctx = { message: { kind: 'group', groupOpenid: 'G2' }, state: {} } as any;
  await createPolicyInjector(acc)(ctx, async () => {});
  assert.strictEqual(ctx.state.policy.groupMode, 'allowlist');
  const notListed = await access(ctx.state.policy, { kind: 'group', senderId: OWNER, groupOpenid: 'G2' });
  assert.strictEqual(notListed.next, 0, '名单外的群被拒');
  const listed = await access(ctx.state.policy, { kind: 'group', senderId: OWNER, groupOpenid: GROUP });
  assert.strictEqual(listed.next, 1, '名单内的群放行');
});

// ======================================================================
//  2. 审批按钮回调
// ======================================================================
group('2. 审批按钮回调');

function buttonEvent(operator?: string, buttonData = `approve:${APPROVAL_ID}:allow-once`): any {
  const evt: any = { id: 'evt1', data: { type: 1, resolved: { button_data: buttonData } } };
  if (operator) evt.user_openid = operator;
  return evt;
}

interface ClickResult { acked: boolean; resolved?: string }

async function click(evt: any, allowFrom: string[] | undefined, ownerEntries: string[] = []): Promise<ClickResult> {
  const result: ClickResult = { acked: false };
  await handleApprovalButton(evt, account(allowFrom), silentLogger, async () => { result.acked = true; }, async (id, decision) => {
    result.resolved = `${id}:${decision}`;
    return true;
  }, ownerEntries);
  return result;
}

await run('allowFrom 仅 sentinel，但在宿主 owner 名单 → 执行；owner 名单为 "*" → 不执行', async () => {
  assert.strictEqual((await click(buttonEvent(OWNER), [SENTINEL], [OWNER])).resolved, `${APPROVAL_ID}:allow-once`);
  assert.strictEqual((await click(buttonEvent(OWNER), [SENTINEL], ['*'])).resolved, undefined);
});

await run('名单内操作者 → 执行决定，ID 与决定解析正确', async () => {
  const r = await click(buttonEvent(OWNER), [OWNER]);
  assert.strictEqual(r.acked, true);
  assert.strictEqual(r.resolved, `${APPROVAL_ID}:allow-once`);
});

await run('名单外操作者 → 不执行决定', async () => {
  const r = await click(buttonEvent(OTHER), [OWNER]);
  assert.strictEqual(r.acked, true, '按钮回调仍需 ack');
  assert.strictEqual(r.resolved, undefined);
});

await run('仅 sentinel / "*" / 空名单 / 无名单 / 无操作者 → 均拒绝', async () => {
  for (const allowFrom of [[SENTINEL], ['*'], [], undefined]) {
    const r = await click(buttonEvent(OWNER), allowFrom);
    assert.strictEqual(r.resolved, undefined, `allowFrom=${JSON.stringify(allowFrom)}`);
  }
  assert.strictEqual((await click(buttonEvent(undefined), [OWNER])).resolved, undefined);
});

await run('群聊按钮按 group_member_openid 识别操作者', async () => {
  const evt = buttonEvent(undefined);
  evt.group_member_openid = OWNER;
  assert.strictEqual((await click(evt, [OWNER])).resolved, `${APPROVAL_ID}:allow-once`);
  assert.strictEqual((await click({ ...evt, group_member_openid: OTHER }, [OWNER])).resolved, undefined);
});

await run('插件审批 ID（plugin:uuid）同样完整解析', async () => {
  const r = await click(buttonEvent(OWNER, 'approve:plugin:aaaaaaaa-bbbb:deny'), [OWNER]);
  assert.strictEqual(r.resolved, 'plugin:aaaaaaaa-bbbb:deny');
});

await run('决定取值非法 / ID 为空 / 决定为空 / 多余段 → 不执行', async () => {
  assert.strictEqual((await click(buttonEvent(OWNER, 'approve:exec:abcd:whatever'), [OWNER])).resolved, undefined);
  assert.strictEqual((await click(buttonEvent(OWNER, 'approve:allow-once'), [OWNER])).resolved, undefined);
  assert.strictEqual((await click(buttonEvent(OWNER, 'approve::deny'), [OWNER])).resolved, undefined);
  assert.strictEqual((await click(buttonEvent(OWNER, 'approve:exec:abcd:'), [OWNER])).resolved, undefined);
  assert.strictEqual((await click(buttonEvent(OWNER, `approve:${APPROVAL_ID}:allow-once:extra`), [OWNER])).resolved, undefined);
});

await run('群事件同时带 user_openid 与 group_member_openid → 以群成员身份为准', async () => {
  // 群事件的操作者是群成员；若被 user_openid 遮蔽，名单内的人可能被误拒、或名单外的人被误放
  const both = { ...buttonEvent(OWNER), group_openid: GROUP, group_member_openid: OTHER };
  assert.strictEqual((await click(both, [OWNER])).resolved, undefined, 'user_openid 在名单内也不能放行');
  const swapped = { ...buttonEvent(OTHER), group_openid: GROUP, group_member_openid: OWNER };
  assert.strictEqual((await click(swapped, [OWNER])).resolved, `${APPROVAL_ID}:allow-once`, '群成员在名单内应放行');
});

await run('单聊事件只带 group_member_openid 也能识别（字段兼容）', async () => {
  const evt = buttonEvent(undefined);
  evt.group_member_openid = OWNER;
  assert.strictEqual((await click(evt, [OWNER])).resolved, `${APPROVAL_ID}:allow-once`);
});

await run('非审批按钮不处理', async () => {
  assert.strictEqual((await click(buttonEvent(OWNER, 'other:1'), [OWNER])).resolved, undefined);
});

await run('resolve 抛错被吞掉，不向外抛', async () => {
  await assert.doesNotReject(() => handleApprovalButton(
    buttonEvent(OWNER),
    account([OWNER]),
    silentLogger,
    async () => {},
    async () => { throw new Error('gateway down'); },
  ));
});

// ======================================================================
//  3. 群配置交互回调鉴权
// ======================================================================
group('3. 群配置交互回调');

interface ConfigUpdateResult { requireMention?: boolean; persisted: boolean; errors: number }

async function configUpdate(
  operator: string | undefined,
  allowFrom: string[] | undefined,
  opts: { requireMention?: string; persistFails?: boolean; extra?: Record<string, unknown>; noGroup?: boolean; ownerEntries?: string[] } = {},
): Promise<ConfigUpdateResult> {
  const errors: string[] = [];
  let mutator: ((cfg: any) => void) | undefined;
  const runtime = {
    version: 'test',
    config: {
      mutateConfigFile: async ({ mutate }: any) => {
        if (opts.persistFails) throw new Error('disk full');
        mutator = mutate;
      },
    },
  };
  const evt: any = {
    id: 'e2',
    group_openid: GROUP,
    data: { type: 2002, resolved: { claw_cfg: { require_mention: opts.requireMention ?? 'always' } } },
    ...opts.extra,
  };
  if (opts.noGroup) delete evt.group_openid;
  if (operator) evt.group_member_openid = operator;
  await handleConfigUpdate(evt, account(allowFrom), runtime as any, { ...silentLogger, error: (m: string) => { errors.push(m); } }, opts.ownerEntries);
  if (!mutator) return { persisted: false, errors: errors.length };
  const cfg: any = { channels: { qqbot: { groups: { [GROUP]: { requireMention: true, prompt: 'p' } } } } };
  mutator(cfg);
  return { requireMention: cfg.channels.qqbot.groups[GROUP].requireMention, persisted: true, errors: errors.length };
}

await run('名单内操作者 → 写入配置', async () => {
  const r = await configUpdate(OWNER, [OWNER]);
  assert.strictEqual(r.persisted, true);
  assert.strictEqual(r.requireMention, false);
  assert.strictEqual(r.errors, 0);
});

await run('require_mention=mention → requireMention=true', async () => {
  const r = await configUpdate(OWNER, [OWNER], { requireMention: 'mention' });
  assert.strictEqual(r.requireMention, true);
});

await run('群事件同时带 user_openid（名单内）与 group_member_openid（名单外）→ 拒绝', async () => {
  const r = await configUpdate(OTHER, [OWNER], { extra: { user_openid: OWNER } });
  assert.strictEqual(r.persisted, false);
});

await run('事件不带群 ID → 不写配置', async () => {
  const r = await configUpdate(OWNER, [OWNER], { noGroup: true });
  assert.strictEqual(r.persisted, false);
});

await run('allowFrom 仅 sentinel，但在宿主 owner 名单 → 放行；owner 为 "*" → 拒绝', async () => {
  assert.strictEqual((await configUpdate(OWNER, [SENTINEL], { ownerEntries: [OWNER] })).persisted, true);
  assert.strictEqual((await configUpdate(OWNER, [SENTINEL], { ownerEntries: ['*'] })).persisted, false);
});

// ======================================================================
//  4. policy-injector 注入宿主 owner 条目
// ======================================================================
group('4. policy-injector 注入宿主 owner 条目');

await run('从当前配置的 commands.ownerAllowFrom 读取并注入', async () => {
  const acc = { accountId: 'default', appId: '1', config: { allowFrom: [SENTINEL] } } as unknown as ResolvedQQBotAccount;
  const runtime = { version: 'test', config: { current: () => ({ commands: { ownerAllowFrom: [`qqbot:${OWNER}`, `telegram:1`] } }) } };
  const ctx = { message: { kind: 'c2c', senderId: OWNER }, state: {} } as any;
  await createPolicyInjector(acc, { getRuntime: () => runtime })(ctx, async () => {});
  assert.deepStrictEqual(ctx.state.policy.ownerAllowFrom, [OWNER]);
  assert.strictEqual(isPolicyAdmin(ctx.state.policy, OWNER), true, 'owner 条目与账户 allowFrom 都要能命中');
  assert.strictEqual(isPolicyAdmin(ctx.state.policy, OTHER), false);
});

await run('拿不到 runtime / 配置 → 不注入（不授予）', async () => {
  const acc = { accountId: 'default', appId: '1', config: {} } as unknown as ResolvedQQBotAccount;
  for (const getRuntime of [undefined, () => null, () => { throw new Error('not ready'); }]) {
    const ctx = { message: { kind: 'c2c' }, state: {} } as any;
    await createPolicyInjector(acc, { getRuntime })(ctx, async () => {});
    assert.strictEqual(isPolicyAdmin(ctx.state.policy, OWNER), false);
  }
});

await run('handleInteraction 的实际接线：allowFrom 仅 sentinel，owner 条目生效', async () => {
  let mutator: ((cfg: any) => void) | undefined;
  const runtime: any = {
    version: 'test',
    config: {
      current: () => ({ commands: { ownerAllowFrom: [`qqbot:${OWNER}`] } }),
      mutateConfigFile: async ({ mutate }: any) => { mutator = mutate; },
    },
  };
  const acked: string[] = [];
  const ack = async (id: string) => { acked.push(id); };
  // 群配置回调：handleInteraction 自己从 runtime 配置读 owner 条目并传下去
  await handleInteraction(
    { id: 'e1', group_openid: GROUP, group_member_openid: OWNER, data: { type: 2002, resolved: { claw_cfg: { require_mention: 'always' } } } } as any,
    account([SENTINEL]),
    runtime,
    silentLogger as any,
    ack,
  );
  assert.strictEqual(mutator !== undefined, true, '名单内的 owner 应能写配置');
  // 审批按钮：经已注册的 approval handler 执行
  const decisions: string[] = [];
  registerApprovalHandler('default', { resolveApproval: async (id: string, d: string) => { decisions.push(`${id}:${d}`); return true; } } as any);
  try {
    await handleInteraction(
      { id: 'e2', user_openid: OWNER, data: { type: 1, resolved: { button_data: `approve:${APPROVAL_ID}:deny` } } } as any,
      account([SENTINEL]),
      runtime,
      silentLogger as any,
      ack,
    );
    await handleInteraction(
      { id: 'e3', user_openid: OTHER, data: { type: 1, resolved: { button_data: `approve:${APPROVAL_ID}:deny` } } } as any,
      account([SENTINEL]),
      runtime,
      silentLogger as any,
      ack,
    );
  } finally {
    unregisterApprovalHandler('default');
  }
  assert.deepStrictEqual(decisions, [`${APPROVAL_ID}:deny`], 'owner 执行一次，名单外用户被拒');
  assert.deepStrictEqual(acked, ['e1', 'e2', 'e3']);
});

await run('名单外成员 → 拒绝，不写配置', async () => {
  assert.strictEqual((await configUpdate(OTHER, [OWNER])).persisted, false);
});

await run('仅 sentinel / "*" / 空名单 / 无名单 → 均拒绝', async () => {
  for (const allowFrom of [[SENTINEL], ['*'], [], undefined]) {
    const r = await configUpdate(OWNER, allowFrom);
    assert.strictEqual(r.persisted, false, `allowFrom=${JSON.stringify(allowFrom)}`);
  }
});

await run('事件不带操作者 → 拒绝', async () => {
  assert.strictEqual((await configUpdate(undefined, [OWNER])).persisted, false);
});

await run('require_mention 取值非法 → 不落库', async () => {
  assert.strictEqual((await configUpdate(OWNER, [OWNER], { requireMention: 'garbage' })).persisted, false);
});

await run('写入失败 → 记录错误日志，不向外抛', async () => {
  const r = await configUpdate(OWNER, [OWNER], { persistFails: true });
  assert.strictEqual(r.errors, 1);
});

// ======================================================================
//  结果汇总
// ======================================================================
console.log('\n' + '='.repeat(50));
console.log(`测试结果: ${passed} 通过, ${failed} 失败, 共 ${passed + failed} 个`);
if (failedTests.length > 0) {
  console.log('\n失败的测试用例:');
  for (const name of failedTests) console.log(`  - ${name}`);
}
console.log('='.repeat(50));

process.exit(failed > 0 ? 1 : 0);
