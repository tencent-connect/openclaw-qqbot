/**
 * QQBot 插件运行时管理。
 *
 * 日志统一由 `utils/plugin-logger.ts` 提供，此处只管理 runtime 实例。
 */

import type { PluginRuntime } from "openclaw/plugin-sdk";
import { setOpenClawVersion } from "./bot-instance.js";
import { bindRefIndexStoreToRuntime, flushAllRefIndexStores } from "./features/ref-index-store.js";
import { getOpenclawVersion } from "./utils/pkg-version.js";

let runtime: PluginRuntime | null = null;
let exitHooksInstalled = false;

export function setQQBotRuntime(next: PluginRuntime) {
  runtime = next;
  const version = getOpenclawVersion(next.version);
  setOpenClawVersion(version);
  // 消息记录写入宿主的插件状态存储
  bindRefIndexStoreToRuntime(next);
  installExitHooksOnce();
}

function installExitHooksOnce(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;

  // 排队中的写入会让事件循环继续保持活动，写完后 beforeExit 会再次触发
  const flush = () => {
    void flushAllRefIndexStores().catch(() => {});
  };

  process.on('beforeExit', flush);
}

export function getQQBotRuntime(): PluginRuntime {
  if (!runtime) throw new Error("QQBot runtime not initialized");
  return runtime;
}

export function tryGetQQBotRuntime(): PluginRuntime | null {
  return runtime;
}
