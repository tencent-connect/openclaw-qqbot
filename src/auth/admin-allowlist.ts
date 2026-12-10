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
 */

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
