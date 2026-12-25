/**
 * 配置类命令：只读快照写入、configWrites 开关、宿主最新配置读取。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ResolvedQQBotAccount } from '../src/types.js';
import { _resetAdaptersCache, getAdapters, persistAuthConfig } from '../src/adapter/resolve.js';
import { botStreaming } from '../src/commands/bot-streaming.js';
import { botGroupAlways } from '../src/commands/bot-group-always.js';
import { botApprove } from '../src/commands/bot-approve.js';
import { handleConfigUpdate } from '../src/gateway/event-handlers.js';
import { readLiveAccountConfig } from '../src/commands/config-util.js';

type ConfigRecord = Record<string, unknown>;

function createRuntime(initial: ConfigRecord, currentOverride?: ConfigRecord) {
  let cfg = structuredClone(initial);
  let lastWriteParams: Record<string, unknown> | undefined;
  let writeCount = 0;
  const runtime = {
    version: '2026.12.10',
    config: {
      current: () => structuredClone(currentOverride ?? cfg),
      mutateConfigFile: async (params: { mutate: (next: ConfigRecord) => void }) => {
        lastWriteParams = params;
        const next = structuredClone(cfg);
        params.mutate(next);
        cfg = next;
        writeCount += 1;
      },
    },
  };
  _resetAdaptersCache();
  return {
    runtime: runtime as unknown as PluginRuntime,
    getConfig: () => cfg,
    getLastWriteParams: () => lastWriteParams,
    getWriteCount: () => writeCount,
  };
}

function frozenAccount(accountId: string, config: ConfigRecord = { streaming: { mode: 'off' }, defaultRequireMention: true }): ResolvedQQBotAccount {
  return {
    accountId,
    config: Object.freeze(config),
  } as unknown as ResolvedQQBotAccount;
}

async function runCommand(command: { handler: (ctx: never) => unknown }, args: string[]): Promise<string> {
  return String(await command.handler({ command: { args } } as never));
}

test('bot-streaming：只读账户快照下开启/关闭不抛错，状态读取宿主最新配置并同步内存', async () => {
  const { runtime, getConfig, getLastWriteParams } = createRuntime({
    channels: { qqbot: { streaming: { mode: 'off' } } },
  });
  const account = frozenAccount('default');
  const command = botStreaming(account, () => runtime);

  const onReply = await runCommand(command, ['on']);
  assert.match(onReply, /流式消息已开启/);
  assert.deepEqual((getConfig().channels as ConfigRecord).qqbot, { streaming: { mode: 'partial' } });
  // 写入参数对齐宿主最新规范：显式 base 与 afterWrite.mode
  assert.equal(getLastWriteParams()?.base, 'source');
  assert.deepEqual(getLastWriteParams()?.afterWrite, { mode: 'auto' });
  // 只读快照被整体替换，其他运行时消费者能立刻读到新值
  assert.deepEqual(account.config.streaming, { mode: 'partial' });

  const statusReply = await runCommand(command, []);
  assert.match(statusReply, /已启用/);

  const offReply = await runCommand(command, ['off']);
  assert.match(offReply, /流式消息已关闭/);
  assert.deepEqual((getConfig().channels as ConfigRecord).qqbot, { streaming: { mode: 'off' } });
});

test('bot-group-always：只读账户快照下写入不抛错，且状态读取宿主最新配置', async () => {
  const { runtime, getConfig } = createRuntime({ channels: { qqbot: {} } });
  const account = frozenAccount('default');
  const command = botGroupAlways(account, () => runtime);

  const reply = await runCommand(command, ['on']);
  assert.match(reply, /群自主发言已设置为/);
  assert.deepEqual((getConfig().channels as ConfigRecord).qqbot, { defaultRequireMention: false });
  assert.equal(account.config.defaultRequireMention, false);

  const statusReply = await runCommand(command, []);
  assert.match(statusReply, /自主判断何时发言/);
});

test('bot-streaming：未配置 streaming 时状态显示未启用，与 shouldUseStreaming 默认关闭一致', async () => {
  const { runtime } = createRuntime({ channels: { qqbot: {} } });
  const account = frozenAccount('default', {});
  const reply = await runCommand(botStreaming(account, () => runtime), []);
  assert.match(reply, /未启用/);
});

test('configWrites=false：禁止账户级在线修改配置，读状态不受影响', async () => {
  const { runtime, getConfig } = createRuntime({
    channels: { qqbot: { configWrites: false, streaming: { mode: 'off' } } },
  });
  const account = frozenAccount('default');
  const command = botStreaming(account, () => runtime);

  const statusReply = await runCommand(command, []);
  assert.match(statusReply, /未启用/);

  const reply = await runCommand(command, ['on']);
  assert.match(reply, /configWrites = false/);
  assert.deepEqual((getConfig().channels as ConfigRecord).qqbot, {
    configWrites: false,
    streaming: { mode: 'off' },
  });
});

test('configWrites：account 级优先于顶层，且覆盖 default 账户条目', async () => {
  const { runtime, getConfig } = createRuntime({
    channels: {
      qqbot: {
        configWrites: true,
        accounts: {
          default: { configWrites: false },
          work: { configWrites: false, streaming: { mode: 'off' } },
        },
      },
    },
  });

  const defaultReply = await runCommand(botGroupAlways(frozenAccount('default'), () => runtime), ['on']);
  assert.match(defaultReply, /configWrites = false/);

  const workAccount = frozenAccount('work');
  const workReply = await runCommand(botStreaming(workAccount, () => runtime), ['on']);
  assert.match(workReply, /configWrites = false/);

  const approveReply = await runCommand(botApprove(workAccount, () => runtime), ['on']);
  assert.match(approveReply, /configWrites = false/);
  assert.equal(getConfig().tools, undefined);
});

test('configWrites：写入锁内 draft 再校验，当前配置快照过期也不能绕过', async () => {
  const stale = { channels: { qqbot: { streaming: { mode: 'off' } } } };
  const { runtime, getConfig, getWriteCount } = createRuntime(
    { channels: { qqbot: { configWrites: false, streaming: { mode: 'off' } } } },
    stale,
  );
  const command = botStreaming(frozenAccount('default'), () => runtime);

  const reply = await runCommand(command, ['on']);
  assert.match(reply, /configWrites = false/);
  assert.equal(getWriteCount(), 0);
  assert.deepEqual((getConfig().channels as ConfigRecord).qqbot, {
    configWrites: false,
    streaming: { mode: 'off' },
  });
});

test('命名账户：账户键忽略大小写，不会写出重复条目', async () => {
  const { runtime, getConfig } = createRuntime({
    channels: { qqbot: { accounts: { Work: { streaming: { mode: 'off' } } } } },
  });
  const account = frozenAccount('work');
  const command = botStreaming(account, () => runtime);

  await runCommand(command, ['on']);
  const qqbot = (getConfig().channels as ConfigRecord).qqbot as ConfigRecord;
  assert.deepEqual(qqbot.accounts, { Work: { streaming: { mode: 'partial' } } });
});

test('命名账户：最新配置缺少该账户时不回退顶层配置，写入落在 accounts 下', async () => {
  const { runtime, getConfig } = createRuntime({
    channels: { qqbot: { streaming: { mode: 'partial' } } },
  });
  const account = frozenAccount('work');
  const live = readLiveAccountConfig(account, () => runtime);
  assert.deepEqual(live.streaming, { mode: 'off' });

  const command = botStreaming(account, () => runtime);
  const statusReply = await runCommand(command, []);
  assert.match(statusReply, /未启用/);

  await runCommand(command, ['on']);
  const qqbot = (getConfig().channels as ConfigRecord).qqbot as ConfigRecord;
  assert.deepEqual(qqbot.accounts, { work: { streaming: { mode: 'partial' } } });
  assert.deepEqual(qqbot.streaming, { mode: 'partial' });
});

test('interaction 群配置写入同样受 configWrites 约束', async () => {
  const cfg = { channels: { qqbot: { configWrites: false, allowFrom: ['owner'] } } };
  const { runtime, getWriteCount } = createRuntime(cfg);
  const logs: string[] = [];
  const logger = {
    info: () => {},
    warn: (msg: string) => logs.push(msg),
    error: (msg: string) => logs.push(msg),
    debug: () => {},
    child: () => logger,
  };
  const evt = {
    id: 'e1',
    group_openid: 'group-1',
    group_member_openid: 'owner',
    data: { type: 2002, resolved: { claw_cfg: { require_mention: 'mention' } } },
  };
  await handleConfigUpdate(
    evt as never,
    frozenAccount('default', { allowFrom: ['owner'] }),
    runtime,
    logger as never,
  );

  assert.equal(getWriteCount(), 0);
  assert.ok(logs.some(msg => msg.includes('config writes disabled')));
});

test('bot-approve：原型链属性不会被当作预设参数', async () => {
  const { runtime, getConfig, getWriteCount } = createRuntime({});
  const command = botApprove(frozenAccount('default'), () => runtime);

  for (const arg of ['constructor', '__proto__', 'toString']) {
    const reply = await runCommand(command, [arg]);
    assert.match(reply, /未知参数/);
  }
  assert.equal(getWriteCount(), 0);
  assert.deepEqual(getConfig(), {});
});

test('persistConfig：mutator 返回新对象时也能写入宿主', async () => {
  const { runtime, getConfig, getLastWriteParams } = createRuntime({ channels: {} });
  const adapters = getAdapters(runtime);
  await adapters.persistConfig!(() => ({ channels: { qqbot: { appId: '123' } } }));

  assert.deepEqual(getConfig(), { channels: { qqbot: { appId: '123' } } });
  assert.equal(getLastWriteParams()?.base, 'source');
  assert.deepEqual(getLastWriteParams()?.afterWrite, { mode: 'auto' });
});

test('旧宿主：仅有 config.writeConfigFile 时仍能写入，且支持返回新对象', async () => {
  let written: ConfigRecord | undefined;
  const runtime = {
    version: '2026.4.1',
    config: {
      current: () => ({ channels: {} }),
      writeConfigFile: async (cfg: ConfigRecord) => {
        written = cfg;
      },
    },
  };
  _resetAdaptersCache();
  const adapters = getAdapters(runtime as unknown as PluginRuntime);

  await adapters.persistConfig!((draft: ConfigRecord) => {
    draft.channels = { qqbot: { streaming: { mode: 'partial' } } };
  });
  assert.deepEqual(written?.channels, { qqbot: { streaming: { mode: 'partial' } } });

  await adapters.persistConfig!(() => ({ channels: { qqbot: { streaming: { mode: 'off' } } } }));
  assert.deepEqual(written?.channels, { qqbot: { streaming: { mode: 'off' } } });
});

test('旧宿主：没有 config.current 时仍可切换，状态回退内存配置；configWrites 由 draft 拦截', async () => {
  let cfg: ConfigRecord = { channels: { qqbot: { streaming: { mode: 'off' } } } };
  const runtime = {
    version: '2026.4.1',
    config: {
      mutateConfigFile: async (params: { mutate: (next: ConfigRecord) => void }) => {
        const next = structuredClone(cfg);
        params.mutate(next);
        cfg = next;
      },
    },
  };
  _resetAdaptersCache();
  const account = frozenAccount('default');
  const command = botStreaming(account, () => runtime as unknown as PluginRuntime);

  const onReply = await runCommand(command, ['on']);
  assert.match(onReply, /流式消息已开启/);
  const statusReply = await runCommand(command, []);
  assert.match(statusReply, /已启用/);
  assert.deepEqual((cfg.channels as ConfigRecord).qqbot, { streaming: { mode: 'partial' } });

  let disabledCfg: ConfigRecord = {
    channels: { qqbot: { configWrites: false, streaming: { mode: 'off' } } },
  };
  const disabledRuntime = {
    version: '2026.4.1',
    config: {
      mutateConfigFile: async (params: { mutate: (next: ConfigRecord) => void }) => {
        const next = structuredClone(disabledCfg);
        params.mutate(next);
        disabledCfg = next;
      },
    },
  };
  _resetAdaptersCache();
  const disabledReply = await runCommand(
    botStreaming(frozenAccount('default'), () => disabledRuntime as unknown as PluginRuntime),
    ['on'],
  );
  assert.match(disabledReply, /configWrites = false/);
  assert.deepEqual((disabledCfg.channels as ConfigRecord).qqbot, {
    configWrites: false,
    streaming: { mode: 'off' },
  });
});

test('persistAuthConfig：兼容忽略 afterWrite 的旧宿主，draft 内容被替换而非依赖返回值', async () => {
  let writtenDraft: ConfigRecord | undefined;
  let capturedParams: Record<string, unknown> | undefined;
  const runtime = {
    config: {
      mutateConfigFile: async (params: Record<string, unknown>) => {
        capturedParams = params;
        const mutate = params.mutate as (draft: ConfigRecord) => void;
        const draft: ConfigRecord = { channels: {} };
        mutate(draft);
        writtenDraft = draft;
      },
    },
  };
  await persistAuthConfig(runtime as unknown as Record<string, unknown>, {
    channels: { qqbot: { appId: '123' } },
  });

  assert.deepEqual(writtenDraft, { channels: { qqbot: { appId: '123' } } });
  assert.equal(capturedParams?.base, 'source');
  assert.deepEqual(capturedParams?.afterWrite, { mode: 'restart', reason: 'qqbot credentials updated' });
});

test('persistAuthConfig：旧宿主只有 config.writeConfigFile 时直接整体写入', async () => {
  let written: Record<string, unknown> | undefined;
  const runtime = {
    config: {
      writeConfigFile: async (cfg: Record<string, unknown>) => {
        written = cfg;
      },
    },
  };
  const next = { channels: { qqbot: { appId: '456' } } };
  await persistAuthConfig(runtime as unknown as Record<string, unknown>, next);

  assert.deepEqual(written, next);
});
