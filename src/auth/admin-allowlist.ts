/**
 * 管理 / 审批授权判定
 *
 * dmPolicy、groupPolicy、通配 "*" 和空名单只决定"能否聊天"，永远不授予
 * 管理命令或审批权限。这里只认 allowFrom 中显式、非通配、非 sentinel 的条目，
 * 与宿主文档的 "Auth: allowlist" 契约一致：
 *   A wildcard allowFrom: ["*"] permits chat but not these commands.
 *
 * sentinel（openclaw:approval-disabled）是宿主 doctor 用来锁定审批的占位符，
 * 不会匹配任何真实 OpenID，这里显式排除。
 * 宿主 `commands.ownerAllowFrom`（通过聊天管理）中适用于本账户的条目同样是管理名单。
 */

import type { PluginRuntime } from 'openclaw/plugin-sdk';
import { getAdapters } from '../adapter/resolve.js';

/** 聊天准入通配符，不构成任何管理或审批授权 */
export const WILDCARD_ALLOW_FROM_ENTRY = '*';

/** 宿主写入的"审批已锁定"占位符 */
export const APPROVALS_DISABLED_SENTINEL = 'openclaw:approval-disabled';

const SENTINEL_NORMALIZED = APPROVALS_DISABLED_SENTINEL.toUpperCase();

type AllowFromEntry = string | number;
type AllowFromInput = ReadonlyArray<AllowFromEntry> | null | undefined;

/**
 * 归一化单个 allowFrom 条目或发送者 ID。
 * 与 config.formatAllowFrom 对齐：去空白、剥离 qqbot: 前缀、转大写。
 */
export function normalizeAllowFromEntry(entry: AllowFromEntry): string {
  return String(entry).trim().replace(/^qqbot:/i, '').toUpperCase();
}

/** 提取显式管理名单：丢弃 "*" 与 sentinel，归一化并去重 */
export function resolveAdminAllowFrom(allowFrom: AllowFromInput): string[] {
  if (!Array.isArray(allowFrom)) return [];
  const admin: string[] = [];
  for (const entry of allowFrom) {
    if (typeof entry !== 'string' && typeof entry !== 'number') continue;
    const normalized = normalizeAllowFromEntry(entry);
    if (!normalized || normalized === WILDCARD_ALLOW_FROM_ENTRY || normalized === SENTINEL_NORMALIZED) continue;
    if (!admin.includes(normalized)) admin.push(normalized);
  }
  return admin;
}

/** 发送者是否在显式管理名单中；无名单、无身份一律拒绝 */
export function isAdminAuthorized(allowFrom: AllowFromInput, senderId?: string | null): boolean {
  const admin = resolveAdminAllowFrom(allowFrom);
  if (admin.length === 0) return false;
  if (typeof senderId !== 'string' || !senderId.trim()) return false;
  return admin.includes(normalizeAllowFromEntry(senderId));
}

// ─── 宿主 owner 名单 ─────────────────────────────────────────

/** 宿主 `commands.ownerAllowFrom` 的条目形态：account:<channel>:<account>:<sender> */
const ACCOUNT_QUALIFIED_OWNER_PATTERN = /^account:([^:]+):([^:]*):(.+)$/i;

/** 本插件在宿主里的通道 ID */
const QQBOT_CHANNEL_ID = 'qqbot';
/** 宿主的默认账户 ID */
const DEFAULT_ACCOUNT_ID = 'default';

/**
 * 解析宿主 `commands.ownerAllowFrom` 中适用于本 qqbot 账户的条目，返回归一化后的发送者 ID。
 *
 * 与宿主 `resolveCommandOwnerEntryForAccount` 同一口径：
 *   - `account:qqbot:<账户>:<OpenID>`：仅限指定账户
 *   - `qqbot:<OpenID>`：本通道全部账户
 *   - 不带前缀的裸 ID：宿主视为对所有通道生效，这里同样接受
 *   - 其他通道前缀的条目（如 `telegram:123`）不适用
 * 通配 "*" 不是授权。
 */
export function resolveOwnerAdminEntries(cfg: unknown, accountId?: string | null): string[] {
  const commands = (cfg as { commands?: { ownerAllowFrom?: unknown } } | null | undefined)?.commands;
  const entries = commands?.ownerAllowFrom;
  if (!Array.isArray(entries)) return [];

  const scopeAccountId = (accountId ?? '').trim().toLowerCase() || DEFAULT_ACCOUNT_ID;
  const owners: string[] = [];
  // 统一走 resolveAdminAllowFrom：归一化、去重，并丢弃 "*" 与 sentinel
  const push = (senderId: string): void => {
    // 只由 "*" 组成的值都是通配写法，不是具体发送者
    if (/^\*+$/.test(senderId.trim())) return;
    for (const normalized of resolveAdminAllowFrom([senderId])) {
      if (!owners.includes(normalized)) owners.push(normalized);
    }
  };

  for (const entry of entries) {
    if (typeof entry !== 'string' && typeof entry !== 'number') continue;
    const value = String(entry).trim();
    if (!value) continue;

    const qualified = ACCOUNT_QUALIFIED_OWNER_PATTERN.exec(value);
    if (qualified) {
      const [, channel, account, sender] = qualified;
      if (channel!.toLowerCase() !== QQBOT_CHANNEL_ID) continue;
      if ((account ?? '').trim().toLowerCase() !== scopeAccountId) continue;
      push(sender!.trim());
      continue;
    }

    const colon = value.indexOf(':');
    if (colon < 0) {
      push(value);
      continue;
    }
    // 带冒号但不是本通道前缀的，可能是其他通道的限定条目，不认
    if (value.slice(0, colon).toLowerCase() !== QQBOT_CHANNEL_ID) continue;
    const sender = value.slice(colon + 1).trim();
    // 旧版 `channel:user:id` 写法已被宿主迁移掉，不认
    if (/^user:/i.test(sender)) continue;
    push(sender);
  }
  return owners;
}

/** 账户的管理名单：宿主 owner 条目 ∪ 账户显式 allowFrom（已归一化、去通配与 sentinel） */
export function resolveAccountAdminAllowFrom(cfg: unknown, accountId?: string | null, allowFrom?: AllowFromInput): string[] {
  return resolveAdminAllowFrom([...resolveOwnerAdminEntries(cfg, accountId), ...(allowFrom ?? [])]);
}

/**
 * 按注入的 `ctx.state.policy` 判定：`ownerAllowFrom`（宿主 owner 条目）或 `allowFrom` 命中任一即可。
 * 两个 key 在注入时都是可选的，缺失按无名单处理。
 */
export function isPolicyAdmin(
  policy: { allowFrom?: AllowFromInput; ownerAllowFrom?: AllowFromInput } | null | undefined,
  senderId?: string | null,
): boolean {
  return isAdminAuthorized(policy?.ownerAllowFrom, senderId) || isAdminAuthorized(policy?.allowFrom, senderId);
}

/** 发送者是否为账户管理员：owner 条目或显式 allowFrom 命中任一即可 */
export function isAccountAdmin(
  cfg: unknown,
  accountId: string | null | undefined,
  allowFrom: AllowFromInput,
  senderId?: string | null,
): boolean {
  return isAdminAuthorized(resolveAccountAdminAllowFrom(cfg, accountId, allowFrom), senderId);
}

/**
 * 从 runtime 的当前配置读取 owner 条目。
 * runtime 缺失或配置不可用时按无名单处理（不授予）。
 */
export function resolveOwnerAdminEntriesFromRuntime(runtime: unknown, accountId?: string | null): string[] {
  if (!runtime || typeof runtime !== 'object') return [];
  try {
    return resolveOwnerAdminEntries(getAdapters(runtime as PluginRuntime).getConfig?.(), accountId);
  } catch {
    return [];
  }
}
