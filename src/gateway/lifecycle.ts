/**
 * Gateway 生命周期管理
 *
 * 封装 startAccount / logoutAccount 的业务逻辑：
 * - 凭证恢复
 * - QQBotGateway 实例创建与注册
 * - Features 初始化（update-checker、approval-handler）
 * - 登出时凭证清除
 */
import type { OpenClawConfig } from 'openclaw/plugin-sdk/core';
import type { ResolvedQQBotAccount } from '../types.js';
import { DEFAULT_ACCOUNT_ID, resolveQQBotAccount, applyQQBotAccountConfig } from '../config.js';
import { getQQBotRuntime } from '../runtime.js';
import { getAdapters } from '../adapter/resolve.js';
import { QQBotGateway } from './qqbot-gateway.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { registerGateway, unregisterGateway, getGateway } from '../outbound/outbound-service.js';
import { saveCredentialBackup, loadCredentialBackup } from '../features/credential-backup.js';
import { triggerUpdateCheck } from '../features/update-checker.js';
import { QQBotApprovalHandler, registerApprovalHandler, unregisterApprovalHandler, getApprovalHandler } from '../features/approval-handler.js';
import { registerNativeApprovalRuntime } from '../features/approval-native.js';
import { flushRefIndexStore } from '../features/ref-index-store.js';

export interface StartAccountContext {
  account: ResolvedQQBotAccount;
  abortSignal?: AbortSignal;
  cfg: any;
  /**
   * 框架传入的基础 logger（无 child 方法）。内部会自动包装为 PluginLogger。
   * 写日志的优先级：info > warn > error > debug，方法均为必选。
   */
  log?: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void; debug: (msg: string) => void };
  getStatus: () => Record<string, unknown>;
  /** 只传变化的字段即可：宿主按字段合并到当前状态上。 */
  setStatus: (s: Record<string, unknown>) => void;
  [key: string]: unknown;
}

/** 等待 features 初始化收尾的最长时间，避免拖住账号的停止或重启。 */
export const FEATURES_DRAIN_TIMEOUT_MS = 5_000;
/** 账户停止时等待消息记录写入宿主存储的最长时间。 */
export const REF_INDEX_FLUSH_TIMEOUT_MS = 2_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 运行账户网关直至结束：凭证恢复 → 创建并注册 gateway → 把 SDK 事件反映到账号状态 → 收尾清理。
 *
 * 以「注册表中仍是本实例」作为所有权令牌：只有仍持有该账号的实例可以上报状态或清理资源，
 * 这样被替换的旧实例既不会覆盖新实例的状态，也不会在清理时把新实例删掉。
 */
export async function runAccountGateway(ctx: StartAccountContext): Promise<void> {
  const { abortSignal, cfg } = ctx;
  const log = createPluginLogger({
    prefix: `[${ctx.account.accountId}]`,
    ...(ctx.log?.info ? { output: ctx.log as PluginLogger } : {}),
  });
  const runtime = getQQBotRuntime();
  const account = await restoreCredentials(ctx, log, runtime);

  // 创建 gateway 实例并注册
  const gw = new QQBotGateway(account, runtime, log);
  registerGateway(account.accountId, gw);

  const isRegistered = () => getGateway(account.accountId) === gw;
  const isLive = () => isRegistered() && !abortSignal?.aborted;
  // 宿主按字段合并状态，只需传变化的字段
  const patch = (next: Record<string, unknown>) => ctx.setStatus(next);

  let features: Promise<void> | undefined;
  try {
    await gw.start(
      {
        onReady: () => {
          if (!isLive()) return;
          saveCredentialBackup(account.accountId, account.appId, account.clientSecret);
          patch({ running: true, connected: true, lastConnectedAt: Date.now(), lastError: null });

          // Features belong to this account lifetime, not each WebSocket resume.
          features ??= initFeatures({ account, cfg, log, isRegistered, channelRuntime: ctx.channelRuntime, abortSignal }).catch((e) => {
            log.error(`[qqbot:${account.accountId}] initFeatures error: ${e}`);
          });
        },
        onDisconnected: (event) => {
          if (!isLive()) return;
          // The SDK reconnects on its own; `willReconnect: false` means `start()` is about to reject.
          const detail = event.reason ? ` ${event.reason}` : '';
          const outcome = event.willReconnect ? '' : ' (reconnecting stopped)';
          patch({
            connected: false,
            lastDisconnect: { at: Date.now(), error: `WebSocket closed: ${event.code}${detail}${outcome}` },
          });
        },
        onError: (error) => {
          if (!isLive()) return;
          log.error(`[qqbot:${account.accountId}] Gateway error: ${error.message}`);
          patch({ lastError: error.message });
        },
      },
      abortSignal,
    );
  } catch (error) {
    if (isRegistered()) patch({ lastError: errorMessage(error) });
    throw error;
  } finally {
    if (isRegistered()) {
      patch({ running: false, connected: false });
      await retireAccount({ accountId: account.accountId, log, isRegistered, features });
    }
  }
}

/**
 * 凭证恢复：配置中 appId/secret 为空时，从暂存文件恢复并写回配置；失败则沿用原账号配置。
 */
async function restoreCredentials(
  ctx: StartAccountContext,
  log: PluginLogger,
  runtime: ReturnType<typeof getQQBotRuntime>,
): Promise<ResolvedQQBotAccount> {
  const { account, cfg } = ctx;
  if (account.appId && account.clientSecret) return account;

  const backup = loadCredentialBackup(account.accountId);
  if (!backup) return account;

  log.info(`[qqbot:${account.accountId}] 从暂存文件恢复凭证 (appId=${backup.appId})`);
  try {
    const restoredCfg = applyQQBotAccountConfig(cfg, account.accountId, {
      appId: backup.appId,
      clientSecret: backup.clientSecret,
    });
    const adapters = getAdapters(runtime);
    if (adapters.persistConfig) {
      await adapters.persistConfig(() => restoredCfg);
    }
    return resolveQQBotAccount(restoredCfg, account.accountId);
  } catch (e) {
    log.error(`[qqbot:${account.accountId}] 凭证恢复失败: ${e}`);
    return account;
  }
}

/**
 * 账号生命周期结束后收尾（调用前已标记为离线）：等 features 初始化结束，再释放 gateway 与审批资源。
 *
 * 顺序不能调换：
 * 1. 必须先等 initFeatures 结束。否则仍在进行的初始化会在清理之后重新注册 approval handler，造成泄漏。
 * 2. 等待期间可能已有替换实例注册，所以等待之后要重新确认所有权，避免把替换实例删掉。
 */
async function retireAccount(params: {
  accountId: string;
  log: PluginLogger;
  isRegistered: () => boolean;
  features: Promise<void> | undefined;
}): Promise<void> {
  const { accountId, log, isRegistered, features } = params;
  await settleWithin(features, FEATURES_DRAIN_TIMEOUT_MS);
  if (isRegistered()) {
    await stopAccountGracefully({ accountId, log });
  }
}

/** 等待 promise 结束，最多等 timeoutMs；超时后不再等待，让其自行完成。 */
async function settleWithin(promise: Promise<void> | undefined, timeoutMs: number): Promise<void> {
  if (!promise) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gateway ready 后初始化各 feature 模块
 */
async function initFeatures(params: {
  account: ResolvedQQBotAccount;
  cfg: any;
  log: PluginLogger;
  isRegistered: () => boolean;
  /** 宿主传给 startAccount 的通道运行时，用于登记原生审批上下文 */
  channelRuntime?: unknown;
  abortSignal?: AbortSignal;
}): Promise<void> {
  const { account, cfg, log, isRegistered, channelRuntime, abortSignal } = params;
  // 1. 版本更新检测（后台预热，fire-and-forget）
  triggerUpdateCheck(log);

  const existing = getApprovalHandler(account.accountId);
  if (existing) {
    await existing.stop();
    unregisterApprovalHandler(account.accountId);
  }
  // 等待期间账号可能已被收尾（features 等待超时），此时不再注册新的 handler
  if (!isRegistered()) return;
  const approvalLog = log.child('approval');
  try {
    const handler = new QQBotApprovalHandler({
      accountId: account.accountId,
      appId: account.appId,
      clientSecret: account.clientSecret,
      cfg,
      log: approvalLog,
    });
    registerApprovalHandler(account.accountId, handler);
    await handler.start();
    approvalLog.info('registered');
  } catch (e) {
    approvalLog.debug(`not available: ${e}`);
    return;
  }
  if (!isRegistered()) return;
  // 处理器没有启动时宿主会把它标成禁用且不再重试，所以只在启动后登记
  const handler = getApprovalHandler(account.accountId);
  if (!handler?.isStarted) return;
  try {
    // 登记后宿主会把本账号的审批请求直接交给插件发卡；旧宿主上不登记
    handler.attachNativeRuntime(
      registerNativeApprovalRuntime({ channelRuntime, accountId: account.accountId, abortSignal }),
    );
  } catch (e) {
    approvalLog.warn(`native approval not registered: ${e}`);
  }
}

/**
 * Stop the registered account, also used when the SDK lifecycle exits.
 * Detach its resources before awaiting cleanup so a replacement remains registered.
 */
export async function stopAccountGracefully(params: {
  accountId: string;
  log?: PluginLogger;
}): Promise<void> {
  const { accountId, log } = params;
  const gw = getGateway(accountId);
  const handler = getApprovalHandler(accountId);
  // Release ownership before awaiting cleanup so an old stop cannot remove a replacement.
  unregisterGateway(accountId);
  unregisterApprovalHandler(accountId);
  if (gw) {
    try {
      await gw.stop();
      log?.info(`[qqbot:${accountId}] gateway stopped`);
    } catch (err) {
      log?.error(`[qqbot:${accountId}] gateway stop error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    await handler?.stop();
  } catch {
  }
  // 网关停了之后不会再有新的记录；没写完的记录下次启动时查不到，不影响后续处理
  await settleWithin(flushRefIndexStore(accountId), REF_INDEX_FLUSH_TIMEOUT_MS);
}

/**
 * 登出账户（清除凭证）
 */
export async function logoutAndClearCredentials(params: {
  accountId: string;
  cfg: any;
}): Promise<{ ok: boolean; cleared: boolean; envToken: boolean; loggedOut: boolean }> {
  const { accountId, cfg } = params;
  unregisterGateway(accountId);
  try {
    const h = getApprovalHandler(accountId);
    if (h) await h.stop();
  } catch {
  }
  unregisterApprovalHandler(accountId);

  const nextCfg = { ...cfg } as OpenClawConfig;
  const nextQQBot = cfg.channels?.qqbot ? { ...cfg.channels.qqbot } : undefined;
  let cleared = false;
  let changed = false;

  if (nextQQBot) {
    const qqbot = nextQQBot as Record<string, unknown>;
    if (accountId === DEFAULT_ACCOUNT_ID && qqbot.clientSecret) {
      delete qqbot.clientSecret;
      cleared = true;
      changed = true;
    }
    const accounts = qqbot.accounts as Record<string, Record<string, unknown>> | undefined;
    if (accounts && accountId in accounts) {
      const entry = accounts[accountId];
      if (entry && 'clientSecret' in entry) {
        delete entry.clientSecret;
        cleared = true;
        changed = true;
      }
      if (entry && Object.keys(entry).length === 0) {
        delete accounts[accountId];
        changed = true;
      }
    }
  }

  if (changed && nextQQBot) {
    nextCfg.channels = { ...nextCfg.channels, qqbot: nextQQBot };
    const runtime = getQQBotRuntime();
    const adapters = getAdapters(runtime);
    if (adapters.persistConfig) {
      await adapters.persistConfig(() => nextCfg);
    }
  }

  const resolved = resolveQQBotAccount(changed ? nextCfg : cfg, accountId);
  const loggedOut = resolved.secretSource === 'none';
  const envToken = Boolean(process.env.QQBOT_CLIENT_SECRET);
  return { ok: true, cleared, envToken, loggedOut };
}
