/**
 * QQ Bot ChannelPlugin 定义
 *
 * 薄壳编排层 — 实现 OpenClaw ChannelPlugin 接口，
 * 将各子模块（gateway/outbound/config/features）连接为完整通道插件。
 */
import {
  type ChannelPlugin,
  type OpenClawConfig,
  applyAccountNameToChannelSection,
  deleteAccountFromConfigSection,
  setAccountEnabledInConfigSection,
} from 'openclaw/plugin-sdk/core';

import type { ResolvedQQBotAccount } from './types.js';
import {
  DEFAULT_ACCOUNT_ID,
  listQQBotAccountIds,
  resolveQQBotAccount,
  applyQQBotAccountConfig,
  resolveDefaultQQBotAccountId,
  resolveRequireMention,
  resolveToolPolicy,
  resolveGroupConfig,
} from './config.js';
import { getQQBotRuntime, tryGetQQBotRuntime } from './runtime.js';
import { getAdapters } from './adapter/resolve.js';
import { sendText, getGateway, recallMessage } from './outbound/outbound-service.js';
import { sendMedia } from './outbound/media-send.js';
import { isImageOrVideoFile } from './outbound/local-file-router.js';
import { createPluginLogger, type PluginLogger } from './utils/plugin-logger.js';
import { qqbotSetupWizard } from './setup/surface.js';
import { qqbotLogin, startQrLogin, waitQrLogin } from './setup/login.js';
import {
  normalizeTarget,
  isQQBotTarget,
  inferTargetChatType,
  resolveDirectDeliveryTarget,
  resolveQQBotOutboundSessionRoute,
} from './outbound/target.js';
import { sanitizeQQBotText } from './outbound/sanitize.js';
import { runAccountGateway, logoutAndClearCredentials, stopAccountGracefully } from './gateway/lifecycle.js';
import { loadCredentialBackup } from './features/credential-backup.js';
import { isApprovalPayload } from './features/approval-utils.js';
import { createQQBotApprovalCapability } from './features/approval-native.js';
import { loadNativeApprovalSdk } from './adapter/gateway.js';
import { stripMentionText } from './utils/mention.js';
import { normalizeAllowFromEntry } from './auth/admin-allowlist.js';
import {
  authorizeApprovalAction,
  resolveApprovalAvailability,
  type ApprovalActionParams,
  type ApprovalAvailabilityParams,
} from './auth/approval-auth.js';

/** QQ Bot 单条消息文本长度上限 */
export const TEXT_CHUNK_LIMIT = 5000;

/** 配对通过后发给用户的提示，与宿主 PAIRING_APPROVED_MESSAGE 文案一致 */
const PAIRING_APPROVED_MESSAGE = '✅ OpenClaw access approved. Send a message to start chatting.';

/** 探测结果：undefined 表示还没探测，null 表示宿主不支持原生审批 */
let approvalCapability: ReturnType<typeof createQQBotApprovalCapability> | null | undefined;

// ── GFM 表格检测 ──

/** GFM 表格数据行: | col1 | col2 | */
const GFM_TABLE_DATA_RE = /^\|.+\|.*\|/;
/** GFM 表格分隔行: |---|:---:|---| (1 个或多于 1 个破折号，支持对齐冒号) */
const GFM_TABLE_SEP_RE = /^\|[\s:-]+\|/;

/**
 * 判断一行是否为 GFM 表格行（数据行或分隔行）。
 * 保障 table-aware chunker 不会在表格内部切分。
 */
function isGfmTableLine(line: string): boolean {
  return GFM_TABLE_DATA_RE.test(line) || GFM_TABLE_SEP_RE.test(line);
}

/** 撤回消息的动作名。宿主对 delete 的参数说明更清楚，模型更容易填对；定时任务只能用 unsend */
const RECALL_ACTIONS = ['unsend', 'delete'] as const;

function isRecallAction(action: string): boolean {
  return (RECALL_ACTIONS as readonly string[]).includes(action);
}

/** 按顺序取第一个非空字符串参数 */
function pickParam(params: Record<string, unknown>, names: string[]): string | undefined {
  for (const name of names) {
    const value = params[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/** 账号是否已配置凭证：配置里的 AppSecret，或本地保存的凭证备份 */
function isAccountConfigured(account: ResolvedQQBotAccount | undefined): boolean {
  if (account?.appId && account?.clientSecret) return true;
  return loadCredentialBackup(account?.accountId) !== null;
}

/**
 * 通道已启用，并且账号可用：账号已启用且已配置凭证。
 * 指定 accountId 时只看这个账号，否则看通道里的任一账号。
 */
function hasUsableQQBotAccount(cfg: OpenClawConfig, accountId?: string): boolean {
  const qqbot = cfg.channels?.qqbot as { enabled?: boolean } | undefined;
  if (qqbot?.enabled === false) return false;
  const accountIds = listQQBotAccountIds(cfg);
  const candidates = accountId === undefined ? accountIds : accountIds.filter((id) => id === accountId);
  return candidates.some((id) => {
    const account = resolveQQBotAccount(cfg, id);
    return account.enabled && isAccountConfigured(account);
  });
}

export const qqbotPlugin: ChannelPlugin<ResolvedQQBotAccount> = {
  id: 'qqbot',
  meta: {
    id: 'qqbot',
    label: 'QQ Bot',
    selectionLabel: 'QQ Bot',
    docsPath: '/docs/channels/qqbot',
    blurb: 'Connect to QQ via official QQ Bot API',
    order: 50,
  },
  capabilities: {
    chatTypes: ['direct', 'group'],
    media: true,
    reactions: false,
    threads: false,
    blockStreaming: true,
    // 撤回机器人自己发的消息
    unsend: true,
    // 文字转语音后由插件转成 QQ 语音格式（SILK）发送
    tts: { voice: { synthesisTarget: 'voice-note', transcodesAudio: true } },
  },
  // 模型可以用 ask_user 提问，选项以 QQ 内嵌按钮的形式发出
  // 本地安装的宿主类型里还没有这个字段，运行时由支持它的宿主读取
  agentPrompt: { questionInputMode: 'buttons' } as unknown as ChannelPlugin<ResolvedQQBotAccount>['agentPrompt'],
  gatewayMethods: ['web.login.start', 'web.login.wait'],
  reload: { configPrefixes: ['channels.qqbot'] },

  // ── 群消息策略 ──
  groups: {
    resolveRequireMention: ({ cfg, accountId, groupId }) => {
      if (!groupId) return undefined;
      return resolveRequireMention(cfg, groupId, accountId ?? undefined);
    },
    resolveToolPolicy: ({ cfg, accountId, groupId }) => {
      if (!groupId) return undefined;
      const policy = resolveToolPolicy(cfg, groupId, accountId ?? undefined);
      if (policy === 'full') return undefined;
      if (policy === 'none') return { allow: [], deny: ['*'] };
      return { allow: [] };
    },
    resolveGroupIntroHint: ({ cfg, accountId, groupId }) => {
      if (!groupId) return undefined;
      const groupCfg = resolveGroupConfig(cfg, groupId, accountId ?? undefined);
      return groupCfg.name ? `当前群: ${groupCfg.name}` : undefined;
    },
  },

  // ── @mention 检测与清理 ──
  mentions: {
    stripMentions: ({ text, ctx }) => {
      const mentions = (ctx as any)?.mentions;
      return stripMentionText(text, mentions);
    },
  },

  // ── 配置管理 ──
  config: {
    listAccountIds: (cfg) => listQQBotAccountIds(cfg),
    resolveAccount: (cfg, accountId) => resolveQQBotAccount(cfg, accountId),
    defaultAccountId: (cfg) => resolveDefaultQQBotAccountId(cfg),
    setAccountEnabled: ({ cfg, accountId, enabled }) =>
      setAccountEnabledInConfigSection({ cfg, sectionKey: 'qqbot', accountId, enabled, allowTopLevel: true }),
    deleteAccount: ({ cfg, accountId }) =>
      deleteAccountFromConfigSection({
        cfg, sectionKey: 'qqbot', accountId,
        clearBaseFields: ['appId', 'clientSecret', 'clientSecretFile', 'name'],
      }),
    isConfigured: (account) => isAccountConfigured(account),
    describeAccount: (account) => ({
      accountId: account?.accountId ?? DEFAULT_ACCOUNT_ID,
      name: account?.name,
      enabled: account?.enabled ?? false,
      configured: Boolean(account?.appId && account?.clientSecret),
      tokenSource: account?.secretSource,
    }),
    resolveAllowFrom: ({ cfg, accountId }: { cfg: OpenClawConfig; accountId?: string | null }) => {
      const account = resolveQQBotAccount(cfg, accountId ?? undefined);
      return (account.config?.allowFrom ?? []).map((e: string | number) => String(e)) as (string | number)[];
    },
    formatAllowFrom: ({ allowFrom }: { allowFrom: (string | number)[] }) =>
      allowFrom
        .map((e: string | number) => String(e).trim())
        .filter(Boolean)
        .map((e: string) => e.replace(/^qqbot:/i, '').toUpperCase()),
  },

  // ── Setup ──
  setup: {
    resolveAccountId: ({ accountId }) => accountId?.trim().toLowerCase() || DEFAULT_ACCOUNT_ID,
    applyAccountName: ({ cfg, accountId, name }) =>
      applyAccountNameToChannelSection({ cfg, channelKey: 'qqbot', accountId, name }),
    validateInput: ({ input }) => {
      if (!input.token && !input.tokenFile && !input.useEnv) {
        return 'QQBot requires --token (format: appId:clientSecret) or --use-env';
      }
      return null;
    },
    applyAccountConfig: ({ cfg, accountId, input }) => {
      let appId = '';
      let clientSecret = '';
      if (input.token) {
        const parts = input.token.split(':');
        if (parts.length === 2) { appId = parts[0]; clientSecret = parts[1]; }
      }
      return applyQQBotAccountConfig(cfg, accountId, {
        appId, clientSecret,
        clientSecretFile: input.tokenFile,
        name: input.name,
      }) as OpenClawConfig;
    },
  },

  setupWizard: qqbotSetupWizard,

  // ── Messaging ──
  messaging: {
    normalizeTarget,
    // 宿主向主人隐式投递（心跳、通知）前，靠它确认目标是私聊；不实现时宿主一律报 no-route
    inferTargetChatType,
    // 宿主按私聊会话发起投递时，靠它得到 QQ Bot 的发送目标；不实现时宿主会写成 user:c2c:<openid>
    resolveDeliveryTarget: resolveDirectDeliveryTarget,
    resolveOutboundSessionRoute: resolveQQBotOutboundSessionRoute,
    targetResolver: {
      looksLikeId: isQQBotTarget,
      hint: 'QQ Bot 目标格式: qqbot:c2c:openid (私聊) 或 qqbot:group:groupid (群聊)',
    },
  },

  // ── message 工具 ──
  actions: {
    // 告知宿主 message 工具在本通道可以 send、unsend 和 delete；指定账号或整个通道没有可用账号时不声明
    describeMessageTool: ({ cfg, accountId }) =>
      hasUsableQQBotAccount(cfg, accountId ?? undefined) ? { actions: ['send', ...RECALL_ACTIONS] } : null,
    supportsAction: ({ action }) => isRecallAction(action),
    handleAction: async ({ action, params, cfg, accountId }) => {
      if (!isRecallAction(action)) {
        throw new Error(`qqbot does not support the "${action}" message action`);
      }
      // 宿主的工具定义里 message_id 是 messageId 的别名
      const messageId = pickParam(params, ['messageId', 'message_id']);
      if (!messageId) throw new Error(`${action} requires messageId`);
      // 宿主把目标归一化到 to；target 作为兜底
      const target = pickParam(params, ['to', 'target']);
      if (!target) throw new Error(`${action} requires a target`);
      const account = resolveQQBotAccount(cfg, accountId ?? undefined);
      const outLog = createOutLog(account.accountId);
      outLog.info(`${action} to=${target} messageId=${messageId}`);
      try {
        await recallMessage({ to: target, messageId, account });
      } catch (err) {
        outLog.error(`${action} failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
      const unsent = { ok: true, unsent: messageId };
      return { content: [{ type: 'text' as const, text: JSON.stringify(unsent) }], details: unsent };
    },
  },

  // ── 出站 ──
  outbound: {
    deliveryMode: 'direct' as const,
    sanitizeText: ({ text }: { text: string; payload: any }) => sanitizeQQBotText(text),
    chunker: (text, limit) => {
      const adapters = getAdapters(getQQBotRuntime());
      if (adapters.chunkMarkdownText) return adapters.chunkMarkdownText(text, limit);
      // fallback（低版本降级）: 按换行边界切分，保留 Markdown 表格完整性
      const lines = text.split('\n');
      const chunks: string[] = [];
      let current = '';
      let tableBuffer: string[] = [];

      const flushTable = () => {
        if (tableBuffer.length === 0) return;
        const tableBlock = tableBuffer.join('\n');
        const candidate = current ? `${current}\n${tableBlock}` : tableBlock;
        if (candidate.length > limit && current) {
          chunks.push(current);
          current = tableBlock;
        } else {
          current = candidate;
        }
        tableBuffer = [];
      };

      for (const line of lines) {
        if (isGfmTableLine(line)) {
          tableBuffer.push(line);
          continue;
        }

        // 遇到非表格行，先刷新缓冲的表格
        flushTable();

        const candidate = current ? `${current}\n${line}` : line;
        if (candidate.length > limit && current) {
          chunks.push(current);
          current = line;
        } else {
          current = candidate;
        }
      }
      // 处理末尾的表格缓冲
      flushTable();
      if (current) chunks.push(current);
      return chunks.length > 0 ? chunks : [text];
    },
    chunkerMode: 'markdown',
    textChunkLimit: TEXT_CHUNK_LIMIT,
    shouldSuppressLocalPayloadPrompt: ({ payload }: any) => isApprovalPayload(payload),
    sendText: async ({ to, text, accountId, replyToId, cfg }) => {
      const account = resolveQQBotAccount(cfg, accountId ?? undefined);
      const outLog = createOutLog(account.accountId);
      outLog.debug(`sendText to=${to} len=${text.length} replyTo=${replyToId ?? '-'}`);
      const result = await sendText({ to, text, accountId, replyToId, account });
      if (result.error) throw new Error(result.error);
      return { channel: 'qqbot' as const, messageId: result.messageId ?? '' };
    },
    sendMedia: async ({ to, text, mediaUrl, accountId, replyToId, audioAsVoice, cfg }) => {
      const resolvedAccountId = accountId ?? resolveDefaultQQBotAccountId(cfg);
      const outLog = createOutLog(resolvedAccountId);
      outLog.debug(`sendMedia to=${to} url=${mediaUrl?.slice(0, 80)} len=${text?.length ?? 0} replyTo=${replyToId ?? '-'} voice=${!!audioAsVoice}`);
      // 宿主的语音标记作用于整条回复：其中的图片和视频仍按原类型发送
      const asVoice = audioAsVoice === true && !isImageOrVideoFile(mediaUrl ?? '');
      const result = await sendMedia({
        to,
        source: mediaUrl ?? '',
        text,
        replyToId,
        accountId: resolvedAccountId,
        log: outLog,
        agentId: resolveMCPAgentId(to, resolvedAccountId, cfg, outLog),
        // 宿主已判定是语音时不再按扩展名推断
        mediaKind: asVoice ? 'voice' : undefined,
      });
      if (result.error) {
        outLog.error(`sendMedia failed: ${result.error}`);
        throw new Error(result.error);
      }
      if (result.fallback) {
        outLog.warn('sendMedia: voice could not be sent as a voice message, sent as a file instead');
      }
      return { channel: 'qqbot' as const, messageId: result.messageId ?? '' };
    },
  },

  // ── 配对 ──
  // 宿主靠它列出可配对通道并在审批通过后通知用户；审批本身由宿主执行
  pairing: {
    idLabel: 'qqbotOpenId',
    // 与 allowFrom 的归一化口径一致：去空白、剥离 qqbot: 前缀、转大写
    normalizeAllowEntry: (entry: string) => normalizeAllowFromEntry(entry),
    notifyApproval: async ({ cfg, id, accountId }) => {
      const account = resolveQQBotAccount(cfg, accountId ?? undefined);
      const peerId = id.trim();
      const to = /^(qqbot:)?(c2c|group):/i.test(peerId) ? peerId : `qqbot:c2c:${peerId}`;
      const result = await sendText({
        to,
        text: PAIRING_APPROVED_MESSAGE,
        accountId: account.accountId,
        account,
      });
      if (result.error) throw new Error(result.error);
    },
  },

  // ── 网关 ──
  gateway: {
    startAccount: (ctx) => runAccountGateway(ctx),
    stopAccount: async (ctx: { accountId: string; log?: any }) => {
      await stopAccountGracefully({
        accountId: ctx.accountId,
        log: ctx.log,
      });
    },
    logoutAccount: (params) => logoutAndClearCredentials(params),
    loginWithQrStart: async ({ accountId }: { accountId?: string }) => startQrLogin(accountId),
    loginWithQrWait: async ({ accountId }: { accountId?: string }) => {
      const result = await waitQrLogin(accountId);
      return { connected: result.connected, message: result.message };
    },
  },

  // ── 登录认证 ──
  auth: {
    login: qqbotLogin as any,
    // 审批权限：仅 allowFrom 显式名单内的用户可批；无显式名单时审批不可用
    authorizeActorAction: (params: ApprovalActionParams) => authorizeApprovalAction(params),
    getActionAvailabilityState: (params: ApprovalAvailabilityParams) => resolveApprovalAvailability(params),
  },

  // ── 原生审批 ──
  // 宿主支持时把审批请求直接交给插件发卡；旧宿主上不声明，审批行为与之前一致
  get approvalCapability() {
    if (approvalCapability === undefined) {
      approvalCapability = loadNativeApprovalSdk() ? createQQBotApprovalCapability() : null;
    }
    return approvalCapability ?? undefined;
  },

  // ── 状态 ──
  status: {
    defaultRuntime: {
      accountId: DEFAULT_ACCOUNT_ID,
      running: false,
      connected: false,
      lastConnectedAt: null,
      lastDisconnect: null,
      lastError: null,
      lastInboundAt: null,
      lastOutboundAt: null,
    },
    buildChannelSummary: ({ snapshot }) => ({
      configured: snapshot.configured ?? false,
      tokenSource: snapshot.tokenSource ?? 'none',
      running: snapshot.running ?? false,
      connected: snapshot.connected ?? false,
      lastConnectedAt: snapshot.lastConnectedAt ?? null,
      lastDisconnect: snapshot.lastDisconnect ?? null,
      lastError: snapshot.lastError ?? null,
    }),
    buildAccountSnapshot: ({ account, runtime }) => ({
      accountId: account?.accountId ?? DEFAULT_ACCOUNT_ID,
      name: account?.name,
      enabled: account?.enabled ?? false,
      configured: Boolean(account?.appId && account?.clientSecret),
      tokenSource: account?.secretSource,
      running: Boolean(runtime?.running ?? false),
      connected: Boolean(runtime?.connected ?? false),
      lastConnectedAt: runtime?.lastConnectedAt ?? null,
      lastDisconnect: runtime?.lastDisconnect ?? null,
      lastError: runtime?.lastError ?? null,
      lastInboundAt: runtime?.lastInboundAt ?? null,
      lastOutboundAt: runtime?.lastOutboundAt ?? null,
    }),
  },
};

function resolveMCPAgentId(to: string, accountId: string, cfg: unknown, log?: PluginLogger): string | undefined {
  try {
    const parts = to.split(':');
    const scope = parts[1];
    const peerId = parts[2];
    if (!scope || !peerId) return undefined;
    const rt = tryGetQQBotRuntime();
    if (!rt) return undefined;
    const route = getAdapters(rt).resolveAgentRoute?.({
      cfg, channel: 'qqbot', accountId,
      peer: { kind: scope === 'group' ? 'group' : 'direct', id: peerId },
    });
    log?.debug(`resolveMCPAgentId to=${to} => agentId=${route?.agentId ?? 'none'}`);
    return route?.agentId;
  } catch { return undefined; }
}

function createOutLog(accountId: string): PluginLogger {
  const gwLog = getGateway(accountId)?.log;
  if (gwLog) return gwLog.child('outbound');
  return createPluginLogger({ forceConsole: true, prefix: `[${accountId}]` }).child('outbound');
}

// Re-export for backward compatibility
export { stripMentionText } from './utils/mention.js';
export { detectWasMentioned } from './utils/mention.js';
