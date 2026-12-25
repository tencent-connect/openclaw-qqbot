import type { ResolvedQQBotAccount } from '../types.js';
import type { SlashCommandHandlerContext } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { getAdapters } from '../adapter/resolve.js';
import { isPolicyAdmin } from '../auth/admin-allowlist.js';
import { findAccountConfigEntry, findAccountConfigKey, isConfigWritesEnabled } from '../config.js';

/**
 * 命令授权检查（用于 SlashCommand.authorized 回调）。
 *
 * 规则：发送者必须在管理名单中——宿主 commands.ownerAllowFrom 的适用条目，
 * 或 allowFrom 的显式名单，命中任一即可。
 * - dmPolicy / groupPolicy、通配 "*"、空名单、审批锁定 sentinel 都不构成授权
 * - open 只表示"任何人可以聊天"，不表示"任何人可以执行管理命令"
 */
export function checkCommandAuth(ctx: SlashCommandHandlerContext): boolean | string {
  const p = (ctx.state as any).policy;
  if (isPolicyAdmin(p, ctx.message.senderId)) return true;
  return [
    '⚠️ 无权限执行此命令',
    '',
    '该命令仅限管理名单中的用户使用。',
    '由所有者把自己的 QQ OpenID 加入 channels.qqbot 的 allowFrom，或宿主 commands.ownerAllowFrom（形如 "qqbot:<OpenID>"）。',
    '发送 /bot-me 可查看自己的 QQ OpenID。',
  ].join('\n');
}

interface PersistResult {
  persist: (updater: (cfg: any) => void) => Promise<void>;
}

const CONFIG_WRITES_DISABLED_REPLY = '⚠️ 当前账户已禁用在线修改配置（configWrites = false）。';

/** 写入回调内发现 configWrites 被关闭时抛出，用于中止写入并返回固定提示 */
class ConfigWritesDisabledError extends Error {}

/** 将写入异常转成用户可读提示 */
function formatPersistError(e: unknown): string {
  if (e instanceof ConfigWritesDisabledError) return CONFIG_WRITES_DISABLED_REPLY;
  return `⚠️ 配置修改失败：${e instanceof Error ? e.message : String(e)}`;
}

/**
 * 底层：获取 persistConfig，统一处理 runtime/adapters 判空与写入开关。
 * @returns [error, result] — error 非空时不可用；result.persist 直接调 persistConfig。
 */
async function resolvePersistFn(
  getRuntime: () => PluginRuntime,
  accountId = 'default',
): Promise<[string | null, PersistResult | null]> {
  const runtime = getRuntime();
  if (!runtime) return ['⚠️ runtime 不可用，无法修改配置。', null];

  const adapters = getAdapters(runtime);
  if (!adapters.persistConfig) {
    return ['⚠️ 当前框架版本不支持在线修改配置，请手动编辑配置文件。', null];
  }

  const cfg = adapters.getConfig?.();
  if (cfg && !isConfigWritesEnabled(cfg, accountId)) {
    return [CONFIG_WRITES_DISABLED_REPLY, null];
  }

  return [
    null,
    {
      // 在宿主写入锁内的 draft 上再校验一次，避免使用过期快照或拿不到当前配置时放行
      persist: (updater: (cfg: any) => void) => adapters.persistConfig!((cfg: any) => {
        if (!isConfigWritesEnabled(cfg, accountId)) throw new ConfigWritesDisabledError();
        updater(cfg);
      }),
    },
  ];
}

/**
 * 持久化更新**账户**配置。自动处理命名账户 / 默认账户路径差异。
 */
export async function updateAccountConfig(
  account: ResolvedQQBotAccount,
  getRuntime: () => PluginRuntime,
  updater: (accountConfig: Record<string, unknown>) => void,
): Promise<string | null> {
  const [err, result] = await resolvePersistFn(getRuntime, account.accountId);
  if (err || !result) return err;

  try {
    await result.persist((cfg: any) => {
      cfg.channels ??= {};
      cfg.channels.qqbot ??= {};

      const qqbot = cfg.channels.qqbot;
      const accountId = account.accountId;
      // 账户条目按忽略大小写查找，避免已有 accounts.Xxx 时又写出一个重复条目
      if (accountId !== 'default') {
        qqbot.accounts ??= {};
        const accountKey = findAccountConfigKey(qqbot.accounts, accountId) ?? accountId;
        qqbot.accounts[accountKey] ??= {};
        updater(qqbot.accounts[accountKey]);
      } else {
        updater(qqbot);
      }
    });
    return null;
  } catch (e) {
    return formatPersistError(e);
  }
}

/**
 * 读取宿主最新配置中的当前账户配置；宿主配置快照只读，不能直接改写 account.config。
 * 拿不到宿主配置时回退到已解析账户的配置。
 */
export function readLiveAccountConfig(
  account: ResolvedQQBotAccount,
  getRuntime: () => PluginRuntime,
): Record<string, unknown> {
  const runtime = getRuntime();
  const cfg = runtime ? getAdapters(runtime).getConfig?.() : undefined;
  const channels = (cfg as Record<string, unknown> | undefined)?.channels;
  const qqbot = (channels as Record<string, unknown> | undefined)?.qqbot;
  if (!qqbot || typeof qqbot !== 'object') {
    return account.config as Record<string, unknown>;
  }
  if (account.accountId !== 'default') {
    const named = findAccountConfigEntry((qqbot as Record<string, unknown>).accounts, account.accountId);
    // 命名账户未出现在最新配置中时回退到自身解析结果，不把顶层配置当成账户配置
    return named ?? (account.config as Record<string, unknown>);
  }
  return qqbot as Record<string, unknown>;
}

/** 同步内存中的账户配置；替换对象引用而非改写只读快照，失败时忽略 */
export function syncAccountConfig(account: ResolvedQQBotAccount, patch: Record<string, unknown>): void {
  try {
    account.config = {
      ...(account.config as Record<string, unknown>),
      ...patch,
    } as ResolvedQQBotAccount['config'];
  } catch {
    // 账户对象本身不可写时跳过，后续状态以宿主最新配置为准
  }
}

/**
 * 持久化更新**框架通用**配置（不从 channels.qqbot.accounts 走）。
 * 适用于 tools.exec 等非账户级字段。
 */
export async function updateGlobalConfig(
  getRuntime: () => PluginRuntime,
  updater: (cfg: any) => void,
  account?: ResolvedQQBotAccount,
): Promise<string | null> {
  const [err, result] = await resolvePersistFn(getRuntime, account?.accountId);
  if (err || !result) return err;

  try {
    await result.persist(updater);
    return null;
  } catch (e) {
    return formatPersistError(e);
  }
}
