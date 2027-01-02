/**
 * openclaw setup 引导 — QQ Bot 扫码/手动绑定
 */
import type { OpenClawConfig } from 'openclaw/plugin-sdk';
import { DEFAULT_ACCOUNT_ID, formatDocsLink } from '../adapter/setup.js';
import { qrConnect } from '@tencent-connect/qqbot-connector';
import { applyQQBotAccountConfig, resolveQQBotAccount } from '../config.js';
import { resolveAccountKey } from './account-key.js';

/** 交互式终端扫码默认超时时间（5 分钟），避免后台无限刷新轮询 */
export const DEFAULT_QR_SETUP_TIMEOUT_MS = 5 * 60 * 1000;

type Prompter = {
  select: (opts: { message: string; options: Array<{ value: string; label: string; hint?: string }> }) => Promise<string>;
  text: (opts: { message: string; validate?: (v: string) => string | undefined }) => Promise<string>;
  note: (msg: string, title?: string) => Promise<void>;
};

type Runtime = {
  log: (msg: string) => void;
  error: (msg: string) => void;
};

function isConfigured(cfg: OpenClawConfig, accountId: string): boolean {
  const account = resolveQQBotAccount(cfg, accountId);
  return Boolean(account.appId && account.clientSecret);
}

function isInteractiveTerminal(): boolean {
  return Boolean(process.stdout.isTTY && process.stdin.isTTY);
}

async function linkViaQrCode(
  cfg: OpenClawConfig,
  _accountId: string,
  prompter: Prompter,
  rt: Runtime,
  options: { interactive: boolean; timeoutMs: number },
): Promise<OpenClawConfig> {
  if (!options.interactive) {
    await prompter.note(
      '当前处于非交互终端环境，无法在此展示扫码二维码。\n'
      + '请在服务器终端运行以下命令扫码绑定：\n'
      + '  openclaw channels add --channel qqbot\n'
      + '或重新运行配置并选择「手动输入 QQ Bot AppID 和 AppSecret」。',
      'QQ Bot',
    );
    return cfg;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = options.timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, options.timeoutMs)
    : undefined;

  try {
    const accounts: Array<{ appId: string; appSecret: string; userOpenid?: string }> = await qrConnect({
      source: 'openclaw',
      signal: controller.signal,
    });

    if (accounts.length === 0) {
      await prompter.note('未获取到任何 QQ Bot 账号信息。', 'QQ Bot');
      return cfg;
    }

    let next = cfg;
    for (const { appId, appSecret, userOpenid } of accounts) {
      // 同 appId 刷新；零账户 default；已有账户新增 appId
      const key = resolveAccountKey(next, appId);
      next = applyQQBotAccountConfig(next, key, { appId, clientSecret: appSecret });
      next = applyAccountDefaults(next, key, userOpenid);
      rt.log(`绑定成功！账户: ${key} (AppID: ${appId})`);
    }

    return next;
  } catch (err) {
    if (timedOut) {
      rt.error('QQ Bot 扫码超时，已取消轮询。');
      await prompter.note(
        `扫码等待超时，您可以稍后重新运行配置，或选择手动输入。\n文档: ${formatDocsLink('/channels/qqbot', 'qqbot')}`,
        'QQ Bot',
      );
      return cfg;
    }
    rt.error(`QQ Bot 绑定失败: ${String(err)}`);
    await prompter.note(`绑定失败，您可以稍后手动配置。\n文档: ${formatDocsLink('/channels/qqbot', 'qqbot')}`, 'QQ Bot');
    return cfg;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function linkViaManual(cfg: OpenClawConfig, _accountId: string, prompter: Prompter): Promise<OpenClawConfig> {
  const appIdInput = await prompter.text({ message: '请输入 QQ Bot AppID', validate: (v) => v.trim() ? undefined : 'AppID 不能为空' });
  const secret = await prompter.text({ message: '请输入 QQ Bot AppSecret', validate: (v) => v.trim() ? undefined : 'AppSecret 不能为空' });
  const appId = appIdInput.trim();
  const key = resolveAccountKey(cfg, appId);
  let next = applyQQBotAccountConfig(cfg, key, { appId, clientSecret: secret.trim() });
  next = applyAccountDefaults(next, key);
  await prompter.note('✔ QQ Bot 配置完成！', 'QQ Bot');
  return next;
}

export async function finalizeQQBotSetup(params: {
  cfg: OpenClawConfig;
  accountId: string;
  prompter: Prompter;
  runtime: Runtime;
  /** 仅测试或调用方显式覆写 TTY 判断 */
  isInteractive?: boolean;
  /** 扫码超时时间（毫秒），默认 DEFAULT_QR_SETUP_TIMEOUT_MS */
  qrTimeoutMs?: number;
}): Promise<{ cfg: OpenClawConfig }> {
  const accountId = params.accountId.trim() || DEFAULT_ACCOUNT_ID;
  const configured = isConfigured(params.cfg, accountId);
  const interactive = params.isInteractive ?? isInteractiveTerminal();
  const qrTimeoutMs = params.qrTimeoutMs ?? DEFAULT_QR_SETUP_TIMEOUT_MS;

  const mode = await params.prompter.select({
    message: configured ? 'QQ 已绑定，选择操作' : '选择 QQ 绑定方式',
    options: [
      {
        value: 'qr',
        label: interactive ? '扫码绑定（推荐）' : '扫码绑定（需交互式终端）',
        hint: interactive
          ? '使用 QQ 扫描二维码自动完成绑定'
          : '当前为非交互环境，请在终端运行 openclaw channels add --channel qqbot 或改用下方手动输入',
      },
      { value: 'manual', label: '手动输入 QQ Bot AppID 和 AppSecret', hint: '需到 QQ 开放平台 q.qq.com 查看' },
      { value: 'skip', label: configured ? '保持当前配置' : '稍后配置' },
    ],
  });

  let next = params.cfg;
  if (mode === 'qr') {
    next = await linkViaQrCode(next, accountId, params.prompter, params.runtime, {
      interactive,
      timeoutMs: qrTimeoutMs,
    });
  } else if (mode === 'manual') {
    next = await linkViaManual(next, accountId, params.prompter);
  } else if (!configured) {
    await params.prompter.note('您可以稍后运行以下命令重新配置：\n  openclaw channels add', 'QQ Bot');
  }

  return { cfg: next };
}

export function applyAccountDefaults(cfg: OpenClawConfig, accountId: string, userOpenid?: string): OpenClawConfig {
  const next = { ...cfg, channels: { ...cfg.channels } };
  const qqbot = { ...(next.channels?.qqbot as Record<string, unknown> ?? {}) } as Record<string, unknown>;
  const existing = (accountId === DEFAULT_ACCOUNT_ID
    ? qqbot
    : (qqbot.accounts as Record<string, Record<string, unknown> | undefined> | undefined)?.[accountId]) ?? {};

  // 访问策略（allowFrom / dmPolicy）已由 applyQQBotAccountConfig 写好，这里只在拿到扫码用户时收窄。
  // 用户显式设置的 disabled / pairing 属于更严格的策略，绑定流程不改写。
  const defaults: Record<string, unknown> = { streaming: { mode: 'partial' }, mediaMaxMb: 200 };
  if (userOpenid) {
    const existingDmPolicy = typeof existing.dmPolicy === 'string' ? existing.dmPolicy : undefined;
    defaults.dmPolicy = existingDmPolicy === 'disabled' || existingDmPolicy === 'pairing'
      ? existingDmPolicy
      : 'allowlist';
    defaults.allowFrom = [userOpenid];
  }

  if (accountId === DEFAULT_ACCOUNT_ID) {
    Object.assign(qqbot, defaults);
  } else {
    const accounts = { ...(qqbot.accounts as Record<string, unknown> ?? {}) };
    accounts[accountId] = { ...(accounts[accountId] as Record<string, unknown> ?? {}), ...defaults };
    qqbot.accounts = accounts;
  }

  next.channels = { ...next.channels, qqbot };
  return next;
}
