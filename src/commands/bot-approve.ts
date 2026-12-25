import type { SlashCommand } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ResolvedQQBotAccount } from '../types.js';
import { getAdapters } from '../adapter/resolve.js';
import { updateGlobalConfig, checkCommandAuth } from './config-util.js';

type ExecSecurity = 'deny' | 'allowlist' | 'full';
type ExecAsk = 'off' | 'on-miss' | 'always';
type ExecMode = 'deny' | 'allowlist' | 'ask' | 'auto' | 'full';

/** 新宿主 tools.exec.mode 与旧字段 security/ask 的对应关系 */
const LEGACY_POLICY_BY_MODE: Record<ExecMode, { security: ExecSecurity; ask: ExecAsk }> = {
  deny: { security: 'deny', ask: 'off' },
  allowlist: { security: 'allowlist', ask: 'off' },
  ask: { security: 'allowlist', ask: 'on-miss' },
  auto: { security: 'allowlist', ask: 'on-miss' },
  full: { security: 'full', ask: 'off' },
};

const EXEC_MODES = new Set<string>(Object.keys(LEGACY_POLICY_BY_MODE));

/** 宿主从 2026.5.30 起在配置里支持 tools.exec.mode */
const EXEC_MODE_MIN_VERSION: [number, number, number] = [2026, 5, 30];

interface ExecPreset {
  /** 新宿主写入的 mode；没有精确等价的 mode 时为 null，保留旧字段 */
  mode: ExecMode | null;
  security: ExecSecurity;
  ask: ExecAsk;
}

/** 审批预设配置 */
const PRESETS: Record<string, ExecPreset> = {
  on: { mode: 'ask', security: 'allowlist', ask: 'on-miss' },
  off: { mode: 'full', security: 'full', ask: 'off' },
  always: { mode: null, security: 'allowlist', ask: 'always' },
};

interface ExecStatus {
  mode?: ExecMode;
  security: string;
  ask: string;
}

function isExecMode(value: unknown): value is ExecMode {
  return typeof value === 'string' && EXEC_MODES.has(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function parseHostVersion(version: string): [number, number, number] | null {
  const match = /(\d{4})\.(\d{1,2})\.(\d{1,2})/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersion(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}

/** 宿主版本未知时按旧宿主处理，避免写入旧宿主不认识的 mode 字段 */
function hostSupportsExecMode(version: string): boolean {
  const parsed = parseHostVersion(version);
  if (!parsed) return false;
  return compareVersion(parsed, EXEC_MODE_MIN_VERSION) >= 0;
}

/** 读取当前审批配置：优先解读 mode，旧配置回退 security/ask */
function loadExecConfig(cfg: unknown): ExecStatus {
  const exec = asRecord(asRecord(asRecord(cfg)?.tools)?.exec) ?? {};
  if (isExecMode(exec.mode)) {
    const { security, ask } = LEGACY_POLICY_BY_MODE[exec.mode];
    return { mode: exec.mode, security, ask };
  }
  return {
    security: String(exec.security ?? 'deny'),
    ask: String(exec.ask ?? 'on-miss'),
  };
}

/** 各 mode 对应的说明文案 */
const MODE_DESC: Record<ExecMode, string> = {
  deny: '⚠️ 所有命令执行被拒绝',
  allowlist: '仅白名单命令直接执行，其余被拒绝',
  ask: '🛡️ 白名单命令直接执行，其余需审批',
  auto: '🤖 白名单命令直接执行，其余由自动审查模型判断，必要时转人工审批',
  full: '✅ 所有命令无需审批直接执行',
};

/** 格式化当前审批状态 */
function formatStatus(status: ExecStatus): string {
  const { mode, security, ask } = status;
  if (mode) {
    return [
      '🔐 当前审批配置',
      '',
      `🧭 执行模式 (mode): **${mode}**`,
      '',
      MODE_DESC[mode],
    ].join('\n');
  }
  const secIcon = security === 'full' ? '🟢' : security === 'allowlist' ? '🟡' : '🔴';
  const askIcon = ask === 'off' ? '🟢' : ask === 'always' ? '🔴' : '🟡';
  const desc =
    security === 'deny' ? '⚠️ 当前为 deny 模式，所有命令执行被拒绝' :
    security === 'full' && ask === 'off' ? '✅ 所有命令无需审批直接执行' :
    security === 'allowlist' && ask === 'on-miss' ? '🛡️ 白名单命令直接执行，其余需审批' :
    ask === 'always' ? '🔒 每次命令执行都需要人工审批' :
    `ℹ️ security=${security}, ask=${ask}`;

  return [
    '🔐 当前审批配置',
    '',
    `${secIcon} 安全模式 (security): **${security}**`,
    `${askIcon} 审批模式 (ask): **${ask}**`,
    '',
    desc,
  ].join('\n');
}

/**
 * 写入审批预设。
 * 新宿主写 mode 并清掉旧字段；旧宿主或没有等价 mode 的预设写旧字段并清掉 mode，
 * 避免 mode 与 security/ask 共存触发宿主配置校验失败。
 */
function applyExecPreset(exec: Record<string, unknown>, preset: ExecPreset, useMode: boolean): void {
  if (useMode && preset.mode) {
    exec.mode = preset.mode;
    delete exec.security;
    delete exec.ask;
    return;
  }
  delete exec.mode;
  exec.security = preset.security;
  exec.ask = preset.ask;
}

/** 在配置对象的 tools.exec 上执行修改，空对象自动清理 */
function updateExecPolicy(cfg: unknown, updater: (exec: Record<string, unknown>) => void): void {
  const root = asRecord(cfg);
  if (!root) return;
  const tools = asRecord(root.tools) ?? {};
  if (!asRecord(root.tools)) root.tools = tools;
  const exec = asRecord(tools.exec) ?? {};
  if (!asRecord(tools.exec)) tools.exec = exec;

  updater(exec);

  if (Object.keys(exec).length === 0) delete tools.exec;
  if (Object.keys(tools).length === 0) delete root.tools;
}

/** 操作指引菜单 */
function menuText(): string {
  return [
    '🔐 命令执行审批配置',
    '',
    '<qqbot-cmd-input text="/bot-approve on" show="/bot-approve on"/> 开启审批（白名单模式）',
    '<qqbot-cmd-input text="/bot-approve off" show="/bot-approve off"/> 关闭审批',
    '<qqbot-cmd-input text="/bot-approve always" show="/bot-approve always"/> 严格模式',
    '<qqbot-cmd-input text="/bot-approve reset" show="/bot-approve reset"/> 恢复默认',
    '<qqbot-cmd-input text="/bot-approve status" show="/bot-approve status"/> 查看当前配置',
  ].join('\n');
}

/** 生成预设写入后的回复文案 */
function presetReply(arg: string, preset: ExecPreset, useMode: boolean): string {
  const policyLines = useMode && preset.mode
    ? [`• mode = ${preset.mode}`]
    : [`• security = ${preset.security}`, `• ask = ${preset.ask}`];
  if (arg === 'on') {
    return [
      '✅ 审批已开启',
      '',
      ...policyLines,
      '',
      '已批准的命令自动加入白名单，下次直接执行。',
    ].join('\n');
  }
  if (arg === 'off') {
    return [
      '✅ 审批已关闭',
      '',
      ...policyLines,
      '',
      '⚠️ 所有命令将直接执行，不会弹出审批确认。',
    ].join('\n');
  }
  return [
    '✅ 已切换为严格审批模式',
    '',
    ...policyLines,
    '',
    '每个命令都会弹出审批按钮，需手动确认。',
  ].join('\n');
}

/** /bot-approve — 管理命令执行审批配置 */
export function botApprove(account: ResolvedQQBotAccount, getRuntime: () => PluginRuntime): SlashCommand {
  return {
    name: 'bot-approve',
    description: '管理命令执行审批配置',
    scope: 'c2c',
    authorized: checkCommandAuth,
    usage: [
      '/bot-approve            查看操作指引',
      '/bot-approve on         开启审批（白名单模式，推荐）',
      '/bot-approve off        关闭审批，命令直接执行',
      '/bot-approve always     始终审批，每次执行都需审批',
      '/bot-approve reset      恢复框架默认值',
      '/bot-approve status     查看当前审批配置',
    ].join('\n'),
    handler: async (ctx) => {
      const arg = (Array.isArray(ctx.command.args) ? ctx.command.args.join(' ') : String(ctx.command.args ?? '')).trim().toLowerCase();
      const runtime = getRuntime();

      if (!runtime) {
        return '⚠️ runtime 不可用，无法管理审批配置。';
      }

      const adapters = getAdapters(runtime);
      const useMode = hostSupportsExecMode(adapters.version);

      // 无参数 → 操作指引
      if (!arg) {
        return menuText();
      }

      // status → 查看当前配置
      if (arg === 'status') {
        const status = loadExecConfig(adapters.getConfig?.() ?? {});
        return [
          formatStatus(status),
          '',
          '<qqbot-cmd-input text="/bot-approve on" show="/bot-approve on"/> 开启审批',
          '<qqbot-cmd-input text="/bot-approve off" show="/bot-approve off"/> 关闭审批',
          '<qqbot-cmd-input text="/bot-approve always" show="/bot-approve always"/> 严格模式',
          '<qqbot-cmd-input text="/bot-approve reset" show="/bot-approve reset"/> 恢复默认',
        ].join('\n');
      }

      // on / off / always → 写入预设
      const preset = Object.hasOwn(PRESETS, arg) ? PRESETS[arg] : undefined;
      if (preset) {
        const error = await updateGlobalConfig(getRuntime, (cfg) => {
          updateExecPolicy(cfg, (exec) => applyExecPreset(exec, preset, useMode));
        }, account);
        if (error) return error;
        return presetReply(arg, preset, useMode);
      }

      // reset → 删除 tools.exec.mode、security 和 ask
      if (arg === 'reset') {
        const error = await updateGlobalConfig(getRuntime, (cfg) => {
          updateExecPolicy(cfg, (exec) => {
            delete exec.mode;
            delete exec.security;
            delete exec.ask;
          });
        }, account);
        if (error) return error;

        return [
          '✅ 审批配置已重置',
          '',
          '已移除 tools.exec.mode、tools.exec.security 和 tools.exec.ask',
          '框架将按自身默认策略执行；如需开启命令执行，请使用 /bot-approve on',
        ].join('\n');
      }

      return [
        `❌ 未知参数: ${arg}`,
        '',
        '可用选项: on | off | always | reset | status',
      ].join('\n');
    },
  };
}
