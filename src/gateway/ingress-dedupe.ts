/**
 * 入站持久去重
 *
 * 同一条消息重复到达（平台重推、进程重启后重放）只处理一次。
 * 记录保存在宿主的插件状态目录里，重启后仍然有效。
 * 去重存储不可用时放行：宁可重复处理，也不丢消息。
 *
 * 已知限制：去重发生在中间件处理之后。低版本宿主上，处理期间被平台重推的消息
 * 会先被并发锁合并进当前批次，不会在这里被丢弃。
 *
 * 宿主排队消息时（见 dispatch.ts 的 hostQueue），记录在消息入队后、回合执行前就已提交：
 * 进程若在此时退出，重放的消息会被当作重复丢弃。
 */
import { loadInboundDedupeGuard, type InboundDedupeEvent, type InboundDedupeGuard } from '../adapter/dedupe.js';
import type { PluginLogger } from '../utils/plugin-logger.js';

/**
 * 按消息处理一次。重复到达、或同一消息正在处理中时跳过；处理失败时释放认领，允许重试。
 * 认领或提交记录失败说明去重存储不可用，此时照常处理，不丢消息。
 *
 * @returns 是否执行了 process
 */
export async function runOncePerMessage(
  event: InboundDedupeEvent,
  process: () => Promise<void>,
  log?: PluginLogger,
): Promise<boolean> {
  if (!event.messageId) {
    await process();
    return true;
  }

  const guard = await loadInboundDedupeGuard();
  if (!guard) {
    await process();
    return true;
  }

  let claim: Awaited<ReturnType<InboundDedupeGuard['claim']>>;
  try {
    claim = await guard.claim(event);
  } catch (err) {
    log?.warn(`inbound dedupe unavailable, processing anyway msgId=${event.messageId}: ${describe(err)}`);
    await process();
    return true;
  }

  if (claim.kind !== 'claimed') {
    log?.info(`duplicate inbound skipped msgId=${event.messageId} reason=${claim.kind}`);
    return false;
  }

  try {
    await process();
  } catch (err) {
    claim.handle.release({ error: err });
    throw err;
  }

  try {
    await claim.handle.commit();
  } catch (err) {
    log?.warn(`inbound dedupe commit failed msgId=${event.messageId}: ${describe(err)}`);
  }
  return true;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
