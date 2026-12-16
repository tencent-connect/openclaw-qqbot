/**
 * message 工具的动作声明
 *
 * 覆盖：
 *   - 有已启用且已配置凭证的账号时，声明 message 工具可以 send、unsend 和 delete
 *   - 宿主指定账号时只看该账号
 *   - 通道被禁用，或没有任何可用账号时，不声明
 *   - 只有本地凭证备份、没有配置密钥的账号也算可用
 *   - 通道定义不再携带宿主已不读取的适配器
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { beforeEach, describe, it, vi } from 'vitest';
import { qqbotPlugin } from '../src/channel.js';
import { loadCredentialBackup } from '../src/features/credential-backup.js';

// 凭证备份默认按“不存在”处理，用例不读取真实的数据目录
vi.mock('../src/features/credential-backup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/features/credential-backup.js')>()),
  loadCredentialBackup: vi.fn(() => null),
}));

function makeCfg(channel: Record<string, unknown>) {
  return { channels: { qqbot: channel } } as any;
}

/** 取出动作声明函数；插件没有声明时直接让用例失败 */
function describeMessageTool() {
  const describe = qqbotPlugin.actions?.describeMessageTool;
  assert.ok(describe, 'the channel should declare actions.describeMessageTool');
  return describe;
}

const CONFIGURED = { enabled: true, appId: '100001', clientSecret: 'secret' };
const USABLE = { actions: ['send', 'unsend', 'delete'] };

describe('actions.describeMessageTool', () => {
  beforeEach(() => {
    vi.mocked(loadCredentialBackup).mockReset();
    vi.mocked(loadCredentialBackup).mockReturnValue(null);
  });

  it('declares send, unsend and delete for the default account configured at the top level', () => {
    assert.deepEqual(describeMessageTool()({ cfg: makeCfg(CONFIGURED) }), USABLE);
  });

  it('declares the supported actions when the channel-level enabled flag is omitted', () => {
    const cfg = makeCfg({ accounts: { usable: { ...CONFIGURED } } });

    assert.deepEqual(describeMessageTool()({ cfg }), USABLE);
  });

  it('declares nothing when the channel is disabled, even with a usable account', () => {
    const cfg = makeCfg({ enabled: false, accounts: { usable: { ...CONFIGURED } } });

    assert.equal(describeMessageTool()({ cfg }), null);
  });

  it('declares nothing when there is no channel config', () => {
    assert.equal(describeMessageTool()({ cfg: {} as any }), null);
  });

  it('declares nothing when no account is configured', () => {
    const cfg = makeCfg({
      accounts: { unconfigured: { appId: '100001', enabled: true } },
    });

    assert.equal(describeMessageTool()({ cfg }), null);
  });

  it('declares nothing when the configured account is disabled', () => {
    const cfg = makeCfg({ accounts: { disabled: { ...CONFIGURED, enabled: false } } });

    assert.equal(describeMessageTool()({ cfg }), null);
  });

  it('declares the supported actions when any account is usable', () => {
    const cfg = makeCfg({
      accounts: {
        disabled: { ...CONFIGURED, enabled: false },
        usable: { ...CONFIGURED, appId: '100002' },
      },
    });

    assert.deepEqual(describeMessageTool()({ cfg }), USABLE);
  });

  it('only looks at the account the host asks about', () => {
    const cfg = makeCfg({
      accounts: {
        disabled: { ...CONFIGURED, enabled: false },
        usable: { ...CONFIGURED, appId: '100002' },
      },
    });

    assert.deepEqual(describeMessageTool()({ cfg, accountId: 'usable' }), USABLE);
    assert.equal(describeMessageTool()({ cfg, accountId: 'disabled' }), null);
    assert.equal(describeMessageTool()({ cfg, accountId: 'missing' }), null);
  });

  it('treats an account with only a saved credential backup as usable', () => {
    const cfg = makeCfg({ accounts: { backup: { appId: '100001', enabled: true } } });
    vi.mocked(loadCredentialBackup).mockReturnValue({
      accountId: 'backup',
      appId: '100001',
      clientSecret: 'secret',
      savedAt: '2026-12-15T00:00:00.000Z',
    });

    assert.deepEqual(describeMessageTool()({ cfg }), USABLE);
    assert.equal(vi.mocked(loadCredentialBackup).mock.calls.length, 1);
    assert.equal(vi.mocked(loadCredentialBackup).mock.calls[0][0], 'backup');
  });
});

describe('channel definition', () => {
  it('does not carry adapters the host no longer reads', () => {
    for (const key of ['onboarding', 'approvals', 'execApprovals']) {
      assert.equal(key in qqbotPlugin, false, `${key} should be removed`);
    }
  });
});
