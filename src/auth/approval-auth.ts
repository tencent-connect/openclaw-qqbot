/**
 * 宿主审批能力（channel.auth）的真实判定
 *
 * 审批人只认账户的管理名单：宿主 `commands.ownerAllowFrom` 中适用于本账户的条目，
 * 以及账户 allowFrom 中的显式条目。两者都没有时审批整体不可用：
 * 不走"同会话隐式回退"，该回退在开放机器人上会退化为任何人可批。
 */
import type { OpenClawConfig } from 'openclaw/plugin-sdk';
import { resolveQQBotAccount } from '../config.js';
import { normalizeAllowFromEntry, resolveAccountAdminAllowFrom, resolveAdminAllowFrom } from './admin-allowlist.js';

export interface ApprovalActionParams {
  cfg?: OpenClawConfig | null;
  accountId?: string | null;
  senderId?: string | null;
}

export interface ApprovalAvailabilityParams {
  cfg?: OpenClawConfig | null;
  accountId?: string | null;
}

function accountAdminAllowFrom(cfg?: OpenClawConfig | null, accountId?: string | null) {
  if (!cfg) return undefined;
  try {
    return resolveAccountAdminAllowFrom(
      cfg,
      accountId,
      resolveQQBotAccount(cfg, accountId ?? undefined).config?.allowFrom,
    );
  } catch {
    // 配置不可解析时按无名单处理（拒绝）
    return undefined;
  }
}

/** 审批动作可用性：无显式名单即 disabled */
export function resolveApprovalAvailability(
  params: ApprovalAvailabilityParams,
): { kind: 'enabled' } | { kind: 'disabled' } {
  const { cfg, accountId } = params;
  return resolveAdminAllowFrom(accountAdminAllowFrom(cfg, accountId)).length > 0
    ? { kind: 'enabled' as const }
    : { kind: 'disabled' as const };
}

/** 审批动作授权：仅显式名单内的发送者可批 */
export function authorizeApprovalAction({ cfg, accountId, senderId }: ApprovalActionParams): {
  authorized: boolean;
  reason?: string;
} {
  const admin = resolveAdminAllowFrom(accountAdminAllowFrom(cfg, accountId));
  if (admin.length === 0) {
    return { authorized: false, reason: '❌ QQ Bot 未配置审批人（allowFrom 中没有显式 OpenID，宿主 commands.ownerAllowFrom 中也没有适用条目），审批不可用。' };
  }
  const sender = typeof senderId === 'string' && senderId.trim() ? normalizeAllowFromEntry(senderId) : '';
  if (sender && admin.includes(sender)) return { authorized: true };
  return {
    authorized: false,
    reason: `❌ 你不在 QQ Bot 审批名单（allowFrom）中，无权审批。`,
  };
}
