/**
 * /bot-approve：兼容新宿主 tools.exec.mode 与旧宿主 security/ask 配置。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { _resetAdaptersCache } from '../src/adapter/resolve.js';
import { botApprove } from '../src/commands/bot-approve.js';

type ConfigRecord = Record<string, unknown>;

function createRuntime(version: string, initial: ConfigRecord) {
  let cfg = structuredClone(initial);
  let lastParams: Record<string, unknown> | undefined;
  const runtime = {
    version,
    config: {
      current: () => structuredClone(cfg),
      mutateConfigFile: async (params: { mutate: (next: ConfigRecord) => void }) => {
        lastParams = params as unknown as Record<string, unknown>;
        const next = structuredClone(cfg);
        params.mutate(next);
        // 模拟新宿主校验：mode 与 security/ask 不能出现在同一个 exec 对象
        const exec = (next.tools as ConfigRecord | undefined)?.exec as Record<string, unknown> | undefined;
        if (exec && exec.mode !== undefined) {
          assert.equal(exec.security, undefined, 'mode 与 security 不能共存');
          assert.equal(exec.ask, undefined, 'mode 与 ask 不能共存');
        }
        cfg = next;
      },
    },
  };
  _resetAdaptersCache();
  return {
    runtime: runtime as unknown as PluginRuntime,
    getConfig: () => cfg,
    getLastParams: () => lastParams,
  };
}

async function runCommand(runtime: PluginRuntime, args: string[]): Promise<string> {
  const command = botApprove({ accountId: 'default', config: {} } as never, () => runtime);
  return String(await command.handler({ command: { args } } as never));
}

function getExec(cfg: ConfigRecord): Record<string, unknown> | undefined {
  const tools = cfg.tools as ConfigRecord | undefined;
  return tools?.exec as Record<string, unknown> | undefined;
}

test('新宿主 on：写 mode=ask，清掉可能冲突的旧字段并保留其他 exec 配置', async () => {
  const { runtime, getConfig, getLastParams } = createRuntime('2026.12.10', {
    tools: { exec: { mode: 'auto', host: 'gateway', safeBins: ['rg'] } },
  });
  const reply = await runCommand(runtime, ['on']);

  assert.match(reply, /mode = ask/);
  assert.doesNotMatch(reply, /等价于/);
  assert.doesNotMatch(reply, /security =/);
  assert.deepEqual(getExec(getConfig()), { mode: 'ask', host: 'gateway', safeBins: ['rg'] });
  // 写入参数对齐宿主最新规范
  assert.equal(getLastParams()?.base, 'source');
  assert.deepEqual(getLastParams()?.afterWrite, { mode: 'auto' });
});

test('新宿主 off：已有冲突字段时也修正为 mode=full', async () => {
  const { runtime, getConfig } = createRuntime('2026.12.10', {
    tools: { exec: { mode: 'ask', security: 'allowlist', ask: 'on-miss' } },
  });
  const reply = await runCommand(runtime, ['off']);

  assert.match(reply, /mode = full/);
  assert.deepEqual(getExec(getConfig()), { mode: 'full' });
});

test('新宿主 always：没有等价 mode，写旧字段并删除 mode', async () => {
  const { runtime, getConfig } = createRuntime('2026.12.10', {
    tools: { exec: { mode: 'ask', host: 'gateway' } },
  });
  const reply = await runCommand(runtime, ['always']);

  assert.match(reply, /security = allowlist/);
  assert.match(reply, /ask = always/);
  assert.doesNotMatch(reply, /兼容字段/);
  assert.deepEqual(getExec(getConfig()), { security: 'allowlist', ask: 'always', host: 'gateway' });
});

test('旧宿主 on：只写 security/ask，不写 mode', async () => {
  const { runtime, getConfig } = createRuntime('2026.4.1', {
    tools: { exec: { host: 'gateway' } },
  });
  const reply = await runCommand(runtime, ['on']);

  assert.match(reply, /security = allowlist/);
  assert.deepEqual(getExec(getConfig()), { security: 'allowlist', ask: 'on-miss', host: 'gateway' });
  assert.equal(getExec(getConfig())?.mode, undefined);
});

test('版本边界：2026.5.29 按旧宿主写 security/ask，2026.5.30 起写 mode', async () => {
  const legacy = createRuntime('2026.5.29', { tools: { exec: {} } });
  await runCommand(legacy.runtime, ['on']);
  assert.deepEqual(getExec(legacy.getConfig()), { security: 'allowlist', ask: 'on-miss' });

  const modeHost = createRuntime('2026.5.30', { tools: { exec: {} } });
  const reply = await runCommand(modeHost.runtime, ['on']);
  assert.match(reply, /mode = ask/);
  assert.deepEqual(getExec(modeHost.getConfig()), { mode: 'ask' });
});

test('宿主版本未知时按旧宿主处理', async () => {
  const { runtime, getConfig } = createRuntime('unknown', {});
  await runCommand(runtime, ['always']);

  assert.deepEqual(getExec(getConfig()), { security: 'allowlist', ask: 'always' });
});

test('status：只有 mode 时只展示 mode 与对应说明，包含 auto 模式', async () => {
  const { runtime } = createRuntime('2026.12.10', {
    tools: { exec: { mode: 'auto', host: 'gateway' } },
  });
  const reply = await runCommand(runtime, ['status']);

  assert.match(reply, /执行模式 \(mode\): \*\*auto\*\*/);
  assert.doesNotMatch(reply, /security =|security\):/);
  assert.doesNotMatch(reply, /ask\):/);
  assert.match(reply, /自动审查/);
});

test('status：兼容旧 security/ask 配置', async () => {
  const { runtime } = createRuntime('2026.12.10', {
    tools: { exec: { security: 'full', ask: 'off' } },
  });
  const reply = await runCommand(runtime, ['status']);

  assert.match(reply, /安全模式 \(security\): \*\*full\*\*/);
  assert.match(reply, /审批模式 \(ask\): \*\*off\*\*/);
  assert.doesNotMatch(reply, /执行模式/);
  assert.match(reply, /所有命令无需审批/);
});

test('reset：清掉 mode/security/ask 并保留其他 exec 配置', async () => {
  const { runtime, getConfig } = createRuntime('2026.12.10', {
    tools: {
      exec: { mode: 'ask', security: 'allowlist', ask: 'on-miss', host: 'gateway' },
      other: true,
    },
  });
  const reply = await runCommand(runtime, ['reset']);

  assert.match(reply, /tools\.exec\.mode/);
  assert.deepEqual(getConfig(), { tools: { exec: { host: 'gateway' }, other: true } });
});

test('reset：exec 清空后自动清理空的 tools', async () => {
  const { runtime, getConfig } = createRuntime('2026.12.10', {
    tools: { exec: { mode: 'full' } },
  });
  await runCommand(runtime, ['reset']);

  assert.deepEqual(getConfig(), {});
});

test('reset：旧宿主同时清掉 security/ask 并保留其他 exec 配置', async () => {
  const { runtime, getConfig } = createRuntime('2026.4.1', {
    tools: { exec: { security: 'allowlist', ask: 'always', host: 'gateway' } },
  });
  await runCommand(runtime, ['reset']);

  assert.deepEqual(getConfig(), { tools: { exec: { host: 'gateway' } } });
});

test('configWrites=false：拒绝写入 on/reset，但 status 仍可查看', async () => {
  const { runtime, getConfig, getLastParams } = createRuntime('2026.12.10', {
    channels: { qqbot: { configWrites: false } },
    tools: { exec: { mode: 'ask' } },
  });

  const statusReply = await runCommand(runtime, ['status']);
  assert.match(statusReply, /执行模式 \(mode\): \*\*ask\*\*/);

  const onReply = await runCommand(runtime, ['on']);
  assert.match(onReply, /configWrites = false/);
  const resetReply = await runCommand(runtime, ['reset']);
  assert.match(resetReply, /configWrites = false/);
  assert.equal(getLastParams(), undefined);
  assert.deepEqual(getExec(getConfig()), { mode: 'ask' });
});
