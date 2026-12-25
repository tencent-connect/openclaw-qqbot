/**
 * 动态访问控制中间件。
 *
 * 从 ctx.state.policy（由 policy-injector 注入）动态读取策略，支持配置热更新。
 * 模式：disabled | open | allowlist | pairing（仅 c2c）
 */
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import { getPairingApi } from '../adapter/pairing.js';
import { DEFAULT_DM_POLICY, DEFAULT_GROUP_POLICY } from '../config.js';
import { normalizeAllowFromEntry, WILDCARD_ALLOW_FROM_ENTRY } from '../auth/admin-allowlist.js';


/**
 * 创建动态访问控制中间件。
 *
 * 决策优先级：
 *   1. disabled → 拒绝
 *   2. open → 放行
 *   3. allowlist → allowFrom 匹配；名单为空 → 拒绝（与宿主 "allowlist + 空名单" 语义一致）
 *   4. pairing → allowFrom + pairing store，未配对发起挑战
 *
 * 通配 "*" 只放开聊天。名单匹配忽略大小写与 qqbot: 前缀，与管理名单的归一化一致。
 * 策略兜底值取自 config.ts，与 policy-injector 对齐（群默认 open，私聊默认 allowlist）。
 */
export function dynamicAccessControl(params: {
  accountId: string;
  getRuntime: () => any;
}): Middleware {
  const { accountId, getRuntime } = params;

  return async (ctx, next) => {
    const p = ctx.state.policy as Record<string, unknown> | undefined;
    const isGroup = ctx.message.kind === 'group';
    const listLabel = isGroup ? 'groupAllowFrom' : 'allowFrom';
    const mode: string = isGroup
      ? (p?.groupMode as string) ?? DEFAULT_GROUP_POLICY
      : (p?.c2cMode as string) ?? DEFAULT_DM_POLICY;

    if (mode === 'disabled') {
      ctx.log?.info?.(`[access] blocked ${isGroup ? 'group' : 'c2c'} from ${ctx.message.senderId}: policy disabled`);
      ctx.stop('access:policy_disabled');
      return;
    }
    if (mode === 'open') {
      await next();
      return;
    }

    // allowlist / pairing：c2c 用 allowFrom，group 用 groupAllowFrom
    const source = isGroup ? p?.groupAllowFrom : p?.allowFrom;
    const allowList = Array.isArray(source)
      ? source
        .filter((entry): entry is string | number => typeof entry === 'string' || typeof entry === 'number')
        .map((entry) => normalizeAllowFromEntry(entry))
        .filter((entry) => entry.length > 0)
      : [];

    if (mode === 'allowlist' && allowList.length === 0) {
      ctx.log?.info?.(
        `[access] blocked ${isGroup ? 'group' : 'c2c'} from ${ctx.message.senderId}: ${listLabel} is empty`,
      );
      ctx.stop('access:empty_allowlist');
      return;
    }

    if (allowList.includes(WILDCARD_ALLOW_FROM_ENTRY)) {
      await next();
      return;
    }

    const rawId = (isGroup ? ctx.message.groupOpenid : ctx.message.senderId) ?? '';
    const id = normalizeAllowFromEntry(rawId);
    if (id && allowList.includes(id)) {
      await next();
      return;
    }

    // allowlist 未匹配 → pairing 模式尝试 pairing store（仅 c2c）；没有发送者身份就无法配对
    if (mode === 'pairing' && !isGroup) {
      if (!rawId) {
        ctx.log?.info?.('[access] blocked c2c: pairing without sender id');
        ctx.stop('access:missing_sender');
        return;
      }
      await checkPairingMode(ctx, next, {
        accountId,
        getRuntime,
        senderId: rawId,
      });
      return;
    }

    // 未匹配 → 拒绝
    ctx.log?.info?.(
      `[access] blocked ${isGroup ? 'group' : 'c2c'} from ${rawId}: not in ${listLabel}`,
    );
    ctx.stop('access:not_allowlisted');
  };
}

/**
 * pairing 模式：检查 pairing store + 发起配对挑战。
 */
async function checkPairingMode(
  ctx: any,
  next: () => Promise<void>,
  opts: { accountId: string; getRuntime: () => any; senderId: string },
): Promise<void> {
  const api = getPairingApi();
  if (!api) {
    ctx.log?.info?.(`[access] pairing unavailable for ${opts.senderId}`);
    ctx.stop('access:pairing_unavailable');
    return;
  }

  try {
    const storeIds = await api.readAllowFromStore({
      channel: 'qqbot',
      accountId: opts.accountId,
    });
    // 历史条目可能大小写或前缀不一致，按 allowFrom 的归一化口径比较
    const senderKey = normalizeAllowFromEntry(opts.senderId);
    const matched = storeIds.some(
      (entry) => entry === WILDCARD_ALLOW_FROM_ENTRY || normalizeAllowFromEntry(entry) === senderKey,
    );
    if (matched) {
      await next();
      return;
    }

    const challenge = await api.issueChallenge({
      channel: 'qqbot',
      id: opts.senderId,
      accountId: opts.accountId,
    });
    // 宿主的配对回复已包含审批命令 openclaw pairing approve qqbot <code>
    const reply = api.buildReply({
      code: challenge.code,
      channel: 'qqbot',
    });

    ctx.log?.info?.(`[access] pairing required for ${opts.senderId}`);
    await ctx.bot.sendText(ctx.replyTarget, reply).catch(() => {/* ignore */});
    ctx.stop('access:pairing_required');
  } catch (err) {
    ctx.log?.error?.(`[access] pairing error: ${(err as Error).message}`);
    ctx.stop(`access:pairing_error: ${(err as Error).message}`);
  }
}
