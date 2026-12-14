/**
 * 管理命令与审批授权测试
 *
 * 覆盖 P0：
 *   - admin-allowlist 鉴权判定
 *   - checkCommandAuth 不再受 dmPolicy / "*" / sentinel 影响
 *   - 宿主审批能力不再恒返回已授权
 *   - 派发给宿主的命令授权声明来自真实判定
 *   - 安装默认值不再写入 ["*"]
 *
 * 运行方式:  node_modules/.bin/jiti tests/admin-auth.test.ts
 */

import assert from 'node:assert';
import {
  APPROVALS_DISABLED_SENTINEL,
  isAdminAuthorized,
  isAccountAdmin,
  isPolicyAdmin,
  resolveAccountAdminAllowFrom,
  resolveAdminAllowFrom,
  resolveOwnerAdminEntries,
} from '../src/auth/admin-allowlist.js';
import {
  authorizeApprovalAction,
  resolveApprovalAvailability,
} from '../src/auth/approval-auth.js';
import { checkCommandAuth } from '../src/commands/config-util.js';
import { applyAccountDefaults } from '../src/setup/finalize.js';
import { applyQQBotAccountConfig } from '../src/config.js';
import { buildCtxPayload } from '../src/dispatch/ctx-builder.js';

let passed = 0;
let failed = 0;
const failedTests: string[] = [];

function test(name: string, fn: () => void): void {
  try {
    fn();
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
const SENTINEL = APPROVALS_DISABLED_SENTINEL;

function commandCtx(allowFrom: string[] | undefined, senderId: string | undefined): any {
  return {
    state: { policy: { c2cMode: 'open', groupMode: 'open', allowFrom } },
    message: { senderId },
  };
}

// ======================================================================
//  1. admin-allowlist
// ======================================================================
group('1. resolveAdminAllowFrom');

test('保留显式条目并归一化大小写', () => {
  assert.deepStrictEqual(resolveAdminAllowFrom([' abc123 ']), ['ABC123']);
});

test('丢弃 "*" 与 sentinel', () => {
  assert.deepStrictEqual(resolveAdminAllowFrom(['*', SENTINEL, OWNER]), [OWNER]);
});

test('去重', () => {
  assert.deepStrictEqual(resolveAdminAllowFrom([OWNER, OWNER.toLowerCase()]), [OWNER]);
});

test('剥离 qqbot: 前缀（与 formatAllowFrom 对齐）', () => {
  assert.deepStrictEqual(resolveAdminAllowFrom(['qqbot:' + OWNER.toLowerCase()]), [OWNER]);
});

test('非数组 / 空数组 → 空', () => {
  assert.deepStrictEqual(resolveAdminAllowFrom(undefined), []);
  assert.deepStrictEqual(resolveAdminAllowFrom(null), []);
  assert.deepStrictEqual(resolveAdminAllowFrom([]), []);
});

test('sentinel 大小写变体仍不构成授权', () => {
  assert.strictEqual(isAdminAuthorized([SENTINEL.toUpperCase()], OWNER), false);
});

group('2. isAdminAuthorized');

test('显式命中 → true', () => {
  assert.strictEqual(isAdminAuthorized([OWNER, OTHER], OWNER), true);
});

test('仅 sentinel → 拒绝（dmPolicy=open 同样拒绝）', () => {
  assert.strictEqual(isAdminAuthorized([SENTINEL], OWNER), false);
});

test('["*"] → 拒绝', () => {
  assert.strictEqual(isAdminAuthorized(['*'], OWNER), false);
});

test('空名单 / undefined → 拒绝', () => {
  assert.strictEqual(isAdminAuthorized([], OWNER), false);
  assert.strictEqual(isAdminAuthorized(undefined, OWNER), false);
});

test('senderId 缺失或空白 → 拒绝', () => {
  assert.strictEqual(isAdminAuthorized([OWNER], undefined), false);
  assert.strictEqual(isAdminAuthorized([OWNER], ''), false);
  assert.strictEqual(isAdminAuthorized([OWNER], '   '), false);
});

test('大小写与空白差异不影响匹配', () => {
  assert.strictEqual(isAdminAuthorized([OWNER.toLowerCase()], ' ' + OWNER + ' '), true);
});

test('sentinel 与真实 openid 混合 → 真实 openid 可用', () => {
  assert.strictEqual(isAdminAuthorized([SENTINEL, OWNER], OWNER), true);
  assert.strictEqual(isAdminAuthorized([SENTINEL, OWNER], OTHER), false);
});

// ======================================================================
//  3. checkCommandAuth
// ======================================================================
group('3. checkCommandAuth');

test('dmPolicy=open + 仅 sentinel → 拒绝（原漏洞）', () => {
  assert.strictEqual(typeof checkCommandAuth(commandCtx([SENTINEL], OWNER)), 'string');
});

test('dmPolicy=open + "*" → 拒绝', () => {
  assert.strictEqual(typeof checkCommandAuth(commandCtx(['*'], OWNER)), 'string');
});

test('dmPolicy=open + 空名单 → 拒绝', () => {
  assert.strictEqual(typeof checkCommandAuth(commandCtx([], OWNER)), 'string');
});

test('dmPolicy=open + 名单命中 → 放行', () => {
  assert.strictEqual(checkCommandAuth(commandCtx([OWNER], OWNER)), true);
});

test('名单未命中 → 拒绝', () => {
  assert.strictEqual(typeof checkCommandAuth(commandCtx([OWNER], OTHER)), 'string');
});

test('senderId 缺失 → 拒绝', () => {
  assert.strictEqual(typeof checkCommandAuth(commandCtx([OWNER], undefined)), 'string');
});

test('拒绝时返回带 allowFrom 的提示', () => {
  const auth = checkCommandAuth(commandCtx([SENTINEL], OWNER));
  assert.strictEqual(typeof auth, 'string');
  assert.ok(String(auth).includes('allowFrom'));
});

// ======================================================================
//  4. 宿主审批能力
// ======================================================================
group('4. 审批能力');

function authCfg(allowFrom?: string[]): any {
  return { channels: { qqbot: { appId: '1', clientSecret: 's', allowFrom } } };
}

function availability(cfg: any, accountId: string | null = 'default'): { kind: string } {
  return resolveApprovalAvailability({ cfg, accountId });
}

test('仅 sentinel → 可用状态为 disabled', () => {
  assert.deepStrictEqual(availability(authCfg([SENTINEL])), { kind: 'disabled' });
});

test('["*"] / 空名单 / 无配置 / cfg 缺失 → disabled', () => {
  assert.deepStrictEqual(availability(authCfg(['*'])), { kind: 'disabled' });
  assert.deepStrictEqual(availability(authCfg([])), { kind: 'disabled' });
  assert.deepStrictEqual(availability({}), { kind: 'disabled' });
  assert.deepStrictEqual(availability(undefined), { kind: 'disabled' });
  assert.deepStrictEqual(availability(undefined, null), { kind: 'disabled' });
});

test('有显式名单 → enabled', () => {
  assert.deepStrictEqual(availability(authCfg([OWNER])), { kind: 'enabled' });
});

/** 与 channel.auth 的调用形态一致：单个参数对象 */
function authorize(cfg: any, accountId: string | null, senderId?: string | null): { authorized: boolean } {
  return authorizeApprovalAction({ cfg, accountId, senderId });
}

test('仅 sentinel → 审批被拒（原为恒 true）', () => {
  assert.strictEqual(authorize(authCfg([SENTINEL]), 'default', OWNER).authorized, false);
});

test('["*"] → 审批被拒', () => {
  assert.strictEqual(authorize(authCfg(['*']), 'default', OWNER).authorized, false);
});

test('名单内用户 → 可审批', () => {
  assert.strictEqual(authorize(authCfg([OWNER]), 'default', OWNER).authorized, true);
});

test('名单外用户 → 审批被拒', () => {
  assert.strictEqual(authorize(authCfg([OWNER]), 'default', OTHER).authorized, false);
});

test('senderId 缺失 → 审批被拒', () => {
  assert.strictEqual(authorize(authCfg([OWNER]), 'default', undefined).authorized, false);
});

test('命名账户按自身名单判定', () => {
  const cfg = { channels: { qqbot: { allowFrom: [SENTINEL], accounts: { bot2: { allowFrom: [OWNER] } } } } };
  assert.strictEqual(authorize(cfg, 'bot2', OWNER).authorized, true);
  assert.strictEqual(authorize(cfg, 'bot2', OTHER).authorized, false);
  assert.strictEqual(authorize(cfg, 'default', OWNER).authorized, false);
});

// ======================================================================
//  5. 派发时的命令授权声明
// ======================================================================
group('5. buildCtxPayload 命令授权声明');

function dispatchPayload(
  senderId: string,
  allowFrom: string[] | undefined,
  rawBody: string,
  chatScope: 'direct' | 'group' = 'direct',
): any {
  let captured: any;
  const adapters = { buildInboundContext: (params: any) => { captured = params; return params; } } as any;
  const envelope = { senderId, senderName: 'u', targetId: 'bot', messageId: 'm1', chatScope, groupId: 'G1' } as any;
  const assembled = { rawBody, webBody: rawBody, agentBody: rawBody, systemPrompt: '' } as any;
  const ctx = { state: { policy: { c2cMode: 'open', allowFrom } } } as any;
  buildCtxPayload({ assembled, envelope, route: { sessionKey: 's', accountId: 'default' }, msg: {} as any, ctx, adapters });
  return captured;
}

test('群聊同样按发送者名单判定', () => {
  assert.strictEqual(dispatchPayload(OTHER, [SENTINEL], '/reset', 'group').access.commands.authorized, false);
  assert.strictEqual(dispatchPayload(OWNER, [OWNER], '/reset', 'group').access.commands.authorized, true);
});

test('policy 缺失 → 未授权', () => {
  let captured: any;
  const adapters = { buildInboundContext: (params: any) => { captured = params; return params; } } as any;
  const envelope = { senderId: OWNER, targetId: 'bot', messageId: 'm1', chatScope: 'direct' } as any;
  const assembled = { rawBody: '/reset', systemPrompt: '' } as any;
  buildCtxPayload({ assembled, envelope, route: { sessionKey: 's', accountId: 'default' }, msg: {} as any, ctx: { state: {} } as any, adapters });
  assert.strictEqual(captured.access.commands.authorized, false);
});

test('未注册命令来自非名单用户 → 未授权', () => {
  const p = dispatchPayload(OTHER, [SENTINEL], '/reset');
  assert.strictEqual(p.access.commands.authorized, false);
  assert.strictEqual(p.command.authorized, false);
});

test('未注册命令来自名单用户 → 已授权', () => {
  const p = dispatchPayload(OWNER, [OWNER], '/reset');
  assert.strictEqual(p.access.commands.authorized, true);
  assert.strictEqual(p.command.authorized, true);
});

test('["*"] 不产生授权', () => {
  const p = dispatchPayload(OWNER, ['*'], '/reset');
  assert.strictEqual(p.access.commands.authorized, false);
});

test('普通消息不声明命令', () => {
  const p = dispatchPayload(OTHER, [SENTINEL], 'hello');
  assert.strictEqual(p.access.commands.authorized, false);
  assert.strictEqual(p.command, undefined);
});

// ======================================================================
//  6. 安装默认值
// ======================================================================
group('6. 安装默认值');

test('applyQQBotAccountConfig 不再默认 ["*"]', () => {
  const cfg = applyQQBotAccountConfig({} as any, 'default', { appId: '1', clientSecret: 's' });
  const qqbot = (cfg.channels as any).qqbot;
  assert.deepStrictEqual(qqbot.allowFrom, [SENTINEL]);
  assert.strictEqual(qqbot.dmPolicy, 'open');
});

test('已配置的 allowFrom 不被覆盖', () => {
  const base = { channels: { qqbot: { appId: '1', allowFrom: [OWNER], dmPolicy: 'allowlist' } } } as any;
  const cfg = applyQQBotAccountConfig(base, 'default', { appId: '1' });
  const qqbot = (cfg.channels as any).qqbot;
  assert.deepStrictEqual(qqbot.allowFrom, [OWNER]);
  assert.strictEqual(qqbot.dmPolicy, 'allowlist');
});

test('显式 disabled 策略不被放开', () => {
  const base = { channels: { qqbot: { dmPolicy: 'disabled' } } } as any;
  const cfg = applyQQBotAccountConfig(base, 'default', { appId: '1', clientSecret: 's' });
  assert.strictEqual((cfg.channels as any).qqbot.dmPolicy, 'disabled');
});

test('命名账户同样写入 sentinel + open', () => {
  const cfg = applyQQBotAccountConfig({} as any, 'bot2', { appId: '2', clientSecret: 's' });
  const account = (cfg.channels as any).qqbot.accounts.bot2;
  assert.deepStrictEqual(account.allowFrom, [SENTINEL]);
  assert.strictEqual(account.dmPolicy, 'open');
});

test('手动绑定（无 openid）→ open + sentinel，不会锁死聊天', () => {
  // 与 linkViaManual / qqbotLogin 的调用顺序一致
  const bound = applyQQBotAccountConfig({} as any, 'default', { appId: '1', clientSecret: 's' });
  const cfg = applyAccountDefaults(bound, 'default');
  const qqbot = (cfg.channels as any).qqbot;
  assert.strictEqual(qqbot.dmPolicy, 'open');
  assert.deepStrictEqual(qqbot.allowFrom, [SENTINEL]);
});

test('扫码绑定（有 openid）→ allowlist + 扫码用户', () => {
  const cfg = applyAccountDefaults({} as any, 'default', OWNER);
  const qqbot = (cfg.channels as any).qqbot;
  assert.strictEqual(qqbot.dmPolicy, 'allowlist');
  assert.deepStrictEqual(qqbot.allowFrom, [OWNER]);
});

test('已有具体名单 + 手动重跑 → 保持 allowlist，不放开聊天', () => {
  const bound = applyQQBotAccountConfig(
    { channels: { qqbot: { appId: '1', allowFrom: [OWNER], dmPolicy: 'allowlist' } } } as any,
    'default',
    { appId: '1' },
  );
  const cfg = applyAccountDefaults(bound, 'default');
  const qqbot = (cfg.channels as any).qqbot;
  assert.strictEqual(qqbot.dmPolicy, 'allowlist');
  assert.deepStrictEqual(qqbot.allowFrom, [OWNER]);
});

test('已有显式 disabled / pairing 策略不被绑定流程放开', () => {
  for (const dmPolicy of ['disabled', 'pairing']) {
    const bound = applyQQBotAccountConfig({ channels: { qqbot: { dmPolicy } } } as any, 'default', { appId: '1' });
    const cfg = applyAccountDefaults(bound, 'default');
    const qqbot = (cfg.channels as any).qqbot;
    assert.strictEqual(qqbot.dmPolicy, dmPolicy);
    assert.deepStrictEqual(qqbot.allowFrom, [SENTINEL]);
  }
});

test('命名账户的默认值互不影响', () => {
  const bound = applyQQBotAccountConfig(
    { channels: { qqbot: { appId: '1', allowFrom: [OWNER], dmPolicy: 'allowlist' } } } as any,
    'bot2',
    { appId: '2' },
  );
  const cfg = applyAccountDefaults(bound, 'bot2');
  const qqbot = (cfg.channels as any).qqbot;
  assert.deepStrictEqual(qqbot.allowFrom, [OWNER]);
  assert.strictEqual(qqbot.dmPolicy, 'allowlist');
  assert.deepStrictEqual(qqbot.accounts.bot2.allowFrom, [SENTINEL]);
  assert.strictEqual(qqbot.accounts.bot2.dmPolicy, 'open');
});

// ======================================================================
//  7. 宿主 commands.ownerAllowFrom 作为管理名单
// ======================================================================
group('7. resolveOwnerAdminEntries');

function ownerCfg(ownerAllowFrom: unknown): any {
  return { commands: { ownerAllowFrom } };
}

test('qqbot:<OpenID> 适用于本通道所有账户', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`qqbot:${OWNER.toLowerCase()}`]), 'default'), [OWNER]);
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`qqbot:${OWNER}`]), 'bot2'), [OWNER]);
});

test('account:qqbot:<账户>:<OpenID> 仅限指定账户', () => {
  const cfg = ownerCfg([`account:qqbot:bot2:${OWNER}`]);
  assert.deepStrictEqual(resolveOwnerAdminEntries(cfg, 'bot2'), [OWNER]);
  assert.deepStrictEqual(resolveOwnerAdminEntries(cfg, 'default'), []);
  assert.deepStrictEqual(resolveOwnerAdminEntries(cfg, undefined), []);
});

test('account:qqbot:default:<OpenID> 对默认账户生效', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`account:qqbot:default:${OWNER}`]), 'default'), [OWNER]);
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`account:qqbot:default:${OWNER}`]), undefined), [OWNER]);
});

test('其他通道的条目不适用', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`telegram:${OWNER}`, `account:telegram:default:${OWNER}`]), 'default'), []);
});

test('不带前缀的裸 ID 与宿主口径一致：对所有通道生效', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([OWNER.toLowerCase()]), 'default'), [OWNER]);
});

test('"*" 不是授权', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg(['*', `qqbot:*`, `account:qqbot:default:*`]), 'default'), []);
});

test('未配置 / 非数组 / 非法条目 → 空', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(undefined, 'default'), []);
  assert.deepStrictEqual(resolveOwnerAdminEntries({}, 'default'), []);
  assert.deepStrictEqual(resolveOwnerAdminEntries({ commands: { ownerAllowFrom: 'qqbot:x' } }, 'default'), []);
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([null, '  ', 42, {}]), 'default'), ['42']);
});

test('去重并归一化', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`qqbot:${OWNER}`, OWNER, `account:qqbot:default:${OWNER}`]), 'default'), [OWNER]);
});

test('sentinel 与 "*" 的变体经 owner 条目也不构成授权', () => {
  for (const entry of [`qqbot:${SENTINEL}`, SENTINEL, `account:qqbot:default:${SENTINEL}`, 'qqbot:*', 'qqbot: *', 'qqbot:**', 'qqbot: * ']) {
    assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([entry]), 'default'), [], `entry=${JSON.stringify(entry)}`);
  }
  const cfg = ownerCfg([`qqbot:${SENTINEL}`]);
  assert.strictEqual(isAccountAdmin(cfg, 'default', [], SENTINEL), false);
  assert.deepStrictEqual(resolveAccountAdminAllowFrom(cfg, 'default', [SENTINEL, OTHER]), [OTHER]);
});

test('account 限定：账户名忽略大小写与空白；空账户不认', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`account:qqbot: BOT2 :${OWNER}`]), 'bot2'), [OWNER]);
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`account:qqbot::${OWNER}`]), 'default'), []);
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`account:qqbot:default:${OWNER}`]), 'BOT2'), []);
});

test('旧写法 qqbot:user:<id> 与未知前缀不认', () => {
  assert.deepStrictEqual(resolveOwnerAdminEntries(ownerCfg([`qqbot:user:${OWNER}`, `foo:${OWNER}`]), 'default'), []);
});

test('isAccountAdmin / resolveAccountAdminAllowFrom：owner 条目 ∪ 账户 allowFrom', () => {
  const cfg = ownerCfg([`qqbot:${OWNER}`]);
  assert.deepStrictEqual(resolveAccountAdminAllowFrom(cfg, 'default', [OTHER, SENTINEL]), [OWNER, OTHER]);
  assert.strictEqual(isAdminAuthorized(resolveAccountAdminAllowFrom(cfg, 'default', undefined), OWNER), true);
});

test('isPolicyAdmin：policy.ownerAllowFrom 或 policy.allowFrom 命中任一即可', () => {
  assert.strictEqual(isPolicyAdmin({ allowFrom: [SENTINEL], ownerAllowFrom: [OWNER] }, OWNER), true);
  assert.strictEqual(isPolicyAdmin({ allowFrom: [OTHER], ownerAllowFrom: [OWNER] }, OTHER), true);
  assert.strictEqual(isPolicyAdmin({ allowFrom: [OTHER], ownerAllowFrom: [OWNER] }, 'NOPE'), false);
  assert.strictEqual(isPolicyAdmin({ ownerAllowFrom: ['*'] }, OWNER), false);
  assert.strictEqual(isPolicyAdmin({ ownerAllowFrom: [SENTINEL] }, OWNER), false);
  assert.strictEqual(isPolicyAdmin(undefined, OWNER), false);
  assert.strictEqual(isPolicyAdmin({ allowFrom: [OWNER] }, undefined), false);
});

group('7b. 各鉴权点认 owner 条目');

test('checkCommandAuth：allowFrom 仅 sentinel，但在宿主 owner 名单 → 放行', () => {
  const ctx = {
    state: { policy: { c2cMode: 'open', allowFrom: [SENTINEL], ownerAllowFrom: [OWNER] } },
    message: { senderId: OWNER },
  };
  assert.strictEqual(checkCommandAuth(ctx as any), true);
  assert.strictEqual(typeof checkCommandAuth({ ...ctx, message: { senderId: OTHER } } as any), 'string');
});

test('checkCommandAuth：宿主 owner 名单为 "*" 或空 → 仍拒绝', () => {
  for (const ownerAllowFrom of ['a', [], ['*']]) {
    const ctx = { state: { policy: { c2cMode: 'open', allowFrom: [SENTINEL], ownerAllowFrom } }, message: { senderId: OWNER } };
    assert.strictEqual(typeof checkCommandAuth(ctx as any), 'string', `ownerAllowFrom=${JSON.stringify(ownerAllowFrom)}`);
  }
});

test('宿主审批能力：allowFrom 仅 sentinel，owner 命中 → enabled 且可批', () => {
  const cfg = { ...authCfg([SENTINEL]), commands: { ownerAllowFrom: [`qqbot:${OWNER}`] } };
  assert.deepStrictEqual(availability(cfg), { kind: 'enabled' });
  assert.strictEqual(authorize(cfg, 'default', OWNER).authorized, true);
  assert.strictEqual(authorize(cfg, 'default', OTHER).authorized, false);
  assert.strictEqual(authorize(cfg, 'bot2', OWNER).authorized, true, 'qqbot: 前缀对本通道全部账户生效');
});

test('宿主审批能力：owner 条目限定在别的账户 → 仍 disabled', () => {
  const cfg = { ...authCfg([SENTINEL]), commands: { ownerAllowFrom: [`account:qqbot:bot2:${OWNER}`] } };
  assert.deepStrictEqual(availability(cfg), { kind: 'disabled' });
  assert.deepStrictEqual(availability(cfg, 'bot2'), { kind: 'enabled' });
});

test('派发时的命令授权声明认 owner 条目', () => {
  let captured: any;
  const adapters = { buildInboundContext: (params: any) => { captured = params; return params; } } as any;
  const envelope = { senderId: OWNER, targetId: 'bot', messageId: 'm1', chatScope: 'direct' } as any;
  const assembled = { rawBody: '/reset', systemPrompt: '' } as any;
  buildCtxPayload({ assembled, envelope, route: { sessionKey: 's', accountId: 'default' }, msg: {} as any, adapters, ctx: { state: { policy: { allowFrom: [SENTINEL], ownerAllowFrom: [OWNER] } } } as any });
  assert.strictEqual(captured.access.commands.authorized, true);
  assert.strictEqual(captured.command.authorized, true);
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
