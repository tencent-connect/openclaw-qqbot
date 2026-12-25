/**
 * QQBotGateway 事件处理
 *
 * 处理 SDK 的 message / interaction 事件：
 * - message: 中间件处理完毕后，将消息转发到 OpenClaw AI
 * - interaction: 配置更新 / 审批按钮 / 提问按钮
 */

import type { MiddlewareContext, QQBotInboundMessage, InteractionEvent } from '@tencent-connect/qqbot-nodejs';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { dispatchToOpenClaw } from '../dispatch/index.js';
import { runWithRequestContext } from '../request-context.js';
import { getApprovalHandler } from '../features/approval-handler.js';
import { parseQuestionButtonData, resolveQuestionAnswer } from '../features/question-buttons.js';
import { sendText } from '../outbound/outbound-service.js';
import { recordKnownUser } from '../features/proactive.js';
import { noteInboundMessage } from '../outbound/passive-msgid.js';
import { getAdapters } from '../adapter/resolve.js';
import { isPolicyAdmin, resolveOwnerAdminEntriesFromRuntime } from '../auth/admin-allowlist.js';
import { findAccountConfigKey, isConfigWritesEnabled, resolveGroupConfigFromAccount, resolveGroupPolicy, resolveMentionPatterns } from '../config.js';
import { getPackageVersion } from '../utils/pkg-version.js';
import { getOpenClawVersion } from '../bot-instance.js';
import { runOncePerMessage } from './ingress-dedupe.js';

export async function handleMessage(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log: PluginLogger,
): Promise<void> {
  const hlog = log.child('handle');
  const scope = msg.replyTarget.scope;
  const targetId = scope === 'group'
    ? `qqbot:group:${msg.replyTarget.targetId}`
    : `qqbot:c2c:${msg.replyTarget.targetId}`;

  const mergedCount = (ctx.state.mergedMessages as unknown[] | undefined)?.length;
  if (mergedCount) {
    hlog.info(`merged batch count=${mergedCount} msgId=${msg.messageId}`);
  } else {
    hlog.debug(`enter msgId=${msg.messageId} scope=${scope} contentLen=${(msg.content ?? '').length}`);
  }

  try {
    noteInboundMessage(account.accountId, msg.messageId, msg.timestamp, scope, msg.replyTarget.targetId);

    recordKnownUser({
      type: scope === 'group' ? 'group' : 'c2c',
      openid: scope === 'group' ? msg.replyTarget.targetId : msg.senderId,
      accountId: account.accountId,
      nickname: msg.senderName,
      lastInteractionAt: Date.now(),
    });

    await runWithRequestContext(
      {
        accountId: account.accountId,
        messageId: msg.messageId,
        openId: msg.senderId,
        target: targetId,
      },
      () => runOncePerMessage(
        { accountId: account.accountId, messageId: msg.messageId },
        () => dispatchToOpenClaw(ctx, msg, account, runtime, log),
        hlog,
      ),
    );
  } catch (err) {
    hlog.error(`dispatch error: ${err}`);
  }
  hlog.debug(`done msgId=${msg.messageId}`);
}

const INTERACTION_QUERY  = 2001;
const INTERACTION_UPDATE = 2002;

/** 群消息模式开关的合法取值 */
const REQUIRE_MENTION_VALUES = ['mention', 'always'] as const;

export async function handleInteraction(
  event: InteractionEvent,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log: PluginLogger,
  acknowledgeInteraction: (id: string, code?: number, data?: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  // 宿主 commands.ownerAllowFrom 中适用于本账户的条目，交互回调的鉴权与命令共用
  if (event.data?.type === INTERACTION_QUERY) {
    await handleConfigQuery(event, account, runtime, log, acknowledgeInteraction);
    return;
  }
  if (event.data?.type === INTERACTION_UPDATE) {
    await handleConfigUpdate(event, account, runtime, log, resolveOwnerAdminEntriesFromRuntime(runtime, account.accountId));
    try {
      const adapters = getAdapters(runtime);
      const cfg = adapters.getConfig?.() ?? {};
      const groupOpenid = (event as any).group_openid ?? '';
      const updatedCfg = groupOpenid ? resolveGroupConfigFromAccount(account, groupOpenid) : null;
      const requireMention = updatedCfg?.requireMention ?? true;
      const clawCfg = buildClawCfg(requireMention, [], resolveGroupPolicy(cfg, account.accountId));
      await acknowledgeInteraction(event.id, 0, { claw_cfg: clawCfg });
    } catch {
      try { await acknowledgeInteraction(event.id); } catch { /* ignore */ }
    }
    return;
  }

  const question = parseQuestionButtonData(event.data?.resolved?.button_data);
  if (question) {
    await handleQuestionButton(question, event, account, runtime, log, acknowledgeInteraction);
    return;
  }

  await handleApprovalButton(event, account, log, acknowledgeInteraction, (approvalId, decision) => {
    const handler = getApprovalHandler(account.accountId);
    return handler ? handler.resolveApproval(approvalId, decision) : Promise.resolve(false);
  }, resolveOwnerAdminEntriesFromRuntime(runtime, account.accountId));
}

// ── Interaction 子处理 ──

/**
 * 提问按钮：把点击的选项交给宿主。能不能回答由宿主判断，只有发起这一轮的用户点击才生效。
 * QQ 里已发出的消息不能编辑，按钮在问题结束后仍然留着，所以点到已结束的问题时给一句提示；
 * 不是发起这一轮的人点击时也提示一句；答案没有交上去时提示用户改用文字回答。
 */
async function handleQuestionButton(
  question: { questionId: string; optionIndex: number },
  event: InteractionEvent,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log: PluginLogger,
  acknowledgeInteraction: (id: string) => Promise<void>,
): Promise<void> {
  try { await acknowledgeInteraction(event.id); } catch { /* ignore */ }

  const senderId = resolveOperatorId(event);
  if (!senderId) {
    log.warn(`[question] unknown sender id=${question.questionId}`);
    return;
  }
  const status = await resolveQuestionAnswer({
    cfg: getAdapters(runtime).getConfig?.() ?? {},
    accountId: account.accountId,
    senderId,
    questionId: question.questionId,
    optionIndex: question.optionIndex,
    log,
  });
  log.info(`[question] id=${question.questionId} option=${question.optionIndex} status=${status}`);

  const notice = status === 'failed'
    ? '答案没有提交成功，请直接回复文字告诉我你的选择。'
    : status === 'already-terminal'
      ? '这个问题已经结束，不再等待回答。'
      : status === 'denied'
        ? '只有发起这一轮的人可以回答这个问题。'
        : undefined;
  if (!notice) return;

  const groupOpenid = event.group_openid;
  const to = groupOpenid ? `qqbot:group:${groupOpenid}` : `qqbot:c2c:${senderId}`;
  const result = await sendText({ to, text: notice, account });
  if (result.error) log.warn(`[question] notice not sent id=${question.questionId}: ${result.error}`);
}

async function handleConfigQuery(
  event: InteractionEvent,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log: PluginLogger,
  ack: (id: string, code?: number, data?: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  const groupOpenid = (event as any).group_openid ?? '';
  try {
    const adapters = getAdapters(runtime);
    const cfg = adapters.getConfig?.() ?? {};
    const groupCfg = groupOpenid ? resolveGroupConfigFromAccount(account, groupOpenid) : null;
    const requireMention = groupCfg?.requireMention ?? true;
    const agentId = groupOpenid
      ? adapters.resolveAgentRoute?.({ cfg, channel: 'qqbot', accountId: account.accountId, peer: { kind: 'group', id: groupOpenid } })?.agentId
      : undefined;
    const mentionPatterns = resolveMentionPatterns(cfg, agentId);
    const clawCfg = buildClawCfg(requireMention, mentionPatterns, resolveGroupPolicy(cfg, account.accountId));
    log.info(`interaction query: group=${groupOpenid} requireMention=${requireMention}`);
    await ack(event.id, 0, { claw_cfg: clawCfg });
  } catch (err) {
    log.warn(`interaction query failed: ${(err as Error)?.message ?? err}, ack without data`);
    try { await ack(event.id); } catch { /* ignore */ }
  }
}

/**
 * 群配置更新（QQ 客户端"消息模式"开关）。
 *
 * 只允许账户管理名单内的操作者（账户 allowFrom 显式条目，或宿主 commands.ownerAllowFrom
 * 的适用条目）修改本群的 @ 门控；
 * 拿不到操作者或不在名单内一律拒绝。拒绝后不写配置，
 * handleInteraction 仍会按当前配置回应，客户端界面回到实际状态。
 */
export async function handleConfigUpdate(
  event: InteractionEvent,
  account: ResolvedQQBotAccount,
  runtime: PluginRuntime,
  log: PluginLogger,
  ownerEntries: string[] = [],
): Promise<void> {
  const resolved = (event.data as any)?.resolved;
  const update = resolved?.claw_cfg;
  const groupOpenid = (event as any).group_openid ?? '';

  if (!(update?.require_mention !== undefined && groupOpenid)) return;
  // 只接受客户端约定的两个取值，其余（含乱码）不落库
  if (!REQUIRE_MENTION_VALUES.includes(update.require_mention)) return;

  const operatorId = resolveOperatorId(event);

  if (!isAccountAdmin(account, operatorId, ownerEntries)) {
    log.warn(`interaction update denied: group=${groupOpenid} operator=${operatorId ?? 'unknown'} requireMention=${update.require_mention}`);
    return;
  }

  const liveCfg = getAdapters(runtime).getConfig?.();
  if (liveCfg && !isConfigWritesEnabled(liveCfg, account.accountId)) {
    log.warn(`interaction update denied: config writes disabled group=${groupOpenid} account=${account.accountId}`);
    return;
  }

  try {
    await setGroupRequireMention(runtime, account.accountId, groupOpenid, update.require_mention === 'mention');
    log.info(`interaction: group=${groupOpenid} operator=${operatorId} requireMention=${update.require_mention}`);
  } catch (err) {
    log.error(`interaction update failed: ${err}`);
  }
}

/** 审批决定的合法取值（按钮数据的最后一段） */
const APPROVAL_DECISIONS = ['allow-once', 'allow-always', 'deny'] as const;
type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

/** 执行审批决定，返回是否送达 gateway */
export type ApprovalResolver = (approvalId: string, decision: ApprovalDecision) => Promise<boolean>;

/** 审批按钮回调。操作者必须在账户 allowFrom 显式名单内。 */
export async function handleApprovalButton(
  event: InteractionEvent,
  account: ResolvedQQBotAccount,
  log: PluginLogger,
  ack: (id: string) => Promise<void>,
  resolve: ApprovalResolver,
  ownerEntries: string[] = [],
): Promise<void> {
  try { await ack(event.id); } catch { /* ignore */ }

  // 按钮数据为 approve:<approvalId>:<decision>，approvalId 自带冒号（exec:uuid / plugin:uuid），
  // 因此决定取最后一段，ID 取中间全部；按 split(':') 的固定下标取会把 ID 截断
  const buttonData = event.data?.resolved?.button_data;
  if (!buttonData?.startsWith('approve:')) return;

  const body = buttonData.slice('approve:'.length).split(':');
  if (body.length < 2) return;

  const decision = body[body.length - 1] as ApprovalDecision;
  const approvalId = body.slice(0, -1).join(':');
  if (!approvalId || !APPROVAL_DECISIONS.includes(decision)) return;

  // 身份授权校验：操作者需在管理名单中（宿主 owner 条目或 allowFrom 显式名单）
  const operatorId = resolveOperatorId(event);
  if (!isAccountAdmin(account, operatorId, ownerEntries)) {
    log.warn(`[approval] unauthorized operator=${operatorId ?? 'unknown'} account=${account.accountId}`);
    return;
  }

  try {
    await resolve(approvalId, decision);
  } catch (err) {
    log.error(`interaction approve error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const CHANNEL_VER = getPackageVersion();

// ── 授权校验 ──

/**
 * 从交互事件中提取操作者身份标识。
 * 按场景选主字段：群事件（带 group_openid）取 `group_member_openid`，单聊事件取 `user_openid`；
 * 本场景主字段缺失时才尝试另一个，最后走旧字段 `data.resolved.user_id` / `user_openid` 与 `openid`。
 * 主字段按场景定，是为了避免群事件里的 `user_openid` 遮蔽真正的群成员身份。
 */
function resolveOperatorId(event: InteractionEvent): string | undefined {
  const evt = event as any;
  const primary = evt.group_openid
    ? evt.group_member_openid ?? evt.user_openid
    : evt.user_openid ?? evt.group_member_openid;
  return primary
    ?? evt.data?.resolved?.user_id
    ?? evt.data?.resolved?.user_openid
    ?? evt.openid;
}

/**
 * 校验操作者是否为账户管理员（可执行管理命令、审批、修改群配置）。
 * 规则同斜杠命令鉴权：宿主 owner 条目或账户 allowFrom 显式名单命中任一即可；
 * 空名单、通配 "*"、审批锁定 sentinel 都不构成授权。
 */
function isAccountAdmin(account: ResolvedQQBotAccount, operatorId?: string, ownerEntries: string[] = []): boolean {
  return isPolicyAdmin({ allowFrom: account.config?.allowFrom, ownerAllowFrom: ownerEntries }, operatorId);
}

function buildClawCfg(
  requireMention: boolean,
  mentionPatterns: string[],
  groupPolicy: string,
): Record<string, unknown> {
  return {
    channel_type: 'qqbot',
    channel_ver: CHANNEL_VER,
    claw_type: 'openclaw',
    claw_ver: getOpenClawVersion(),
    require_mention: requireMention ? 'mention' : 'always',
    group_policy: groupPolicy,
    mention_patterns: mentionPatterns.join(','),
    online_state: 'online',
  };
}

// ── Config 写入 ──

function setGroupRequireMention(
  runtime: PluginRuntime,
  accountId: string,
  groupOpenid: string,
  requireMention: boolean,
): Promise<void> {
  const adapters = getAdapters(runtime);
  return adapters.persistConfig?.((cfg: any) => {
    // 在写入 draft 上校验，避免拿到旧快照时绕过 configWrites
    if (!isConfigWritesEnabled(cfg, accountId)) {
      throw new Error('config writes disabled (configWrites = false)');
    }
    cfg.channels ??= {};
    cfg.channels.qqbot ??= {};
    const qqbot = cfg.channels.qqbot;
    let groups: Record<string, Record<string, unknown>>;
    if (accountId !== 'default') {
      qqbot.accounts ??= {};
      const accountKey = findAccountConfigKey(qqbot.accounts, accountId) ?? accountId;
      qqbot.accounts[accountKey] ??= {};
      const accountConfig = qqbot.accounts[accountKey];
      accountConfig.groups = { ...accountConfig.groups };
      groups = accountConfig.groups;
    } else {
      qqbot.groups = { ...qqbot.groups };
      groups = qqbot.groups;
    }
    groups[groupOpenid] = { ...groups[groupOpenid], requireMention };
  }) ?? Promise.resolve();
}
