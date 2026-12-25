/**
 * 通道向宿主声明的能力
 *
 * 只声明插件确实实现的能力：语音回复（文字转语音后以 QQ 语音消息发送）、媒体、分块回复。
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { beforeEach, it, vi } from 'vitest';
import type { OpenClawConfig, SendMediaContext } from 'openclaw/plugin-sdk';
import { qqbotPlugin } from '../src/channel.js';

// 凭证备份默认按“不存在”处理，用例不读取真实的数据目录
vi.mock('../src/features/credential-backup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/features/credential-backup.js')>()),
  loadCredentialBackup: vi.fn(() => null),
}));

it('声明私聊和群聊两种会话类型', () => {
  assert.deepEqual(qqbotPlugin.capabilities?.chatTypes, ['direct', 'group']);
});

it('声明支持媒体和分块回复', () => {
  assert.equal(qqbotPlugin.capabilities?.media, true);
  assert.equal(qqbotPlugin.capabilities?.blockStreaming, true);
});

it('声明语音回复：文字转语音后以 QQ 语音消息发送', () => {
  assert.deepEqual(qqbotPlugin.capabilities?.tts, {
    voice: { synthesisTarget: 'voice-note', transcodesAudio: true },
  });
});

it('不声明话题和表情回应', () => {
  assert.equal(qqbotPlugin.capabilities?.threads, false);
  assert.equal(qqbotPlugin.capabilities?.reactions, false);
  assert.equal(qqbotPlugin.capabilities?.polls, undefined);
  assert.equal(qqbotPlugin.capabilities?.edit, undefined);
});

it('声明可以撤回自己发的消息', () => {
  assert.equal(qqbotPlugin.capabilities?.unsend, true);
});

it('声明模型的提问可以用按钮回答', () => {
  assert.equal((qqbotPlugin.agentPrompt as { questionInputMode?: string } | undefined)?.questionInputMode, 'buttons');
});

// ── 原生审批 ──

const { loadNativeApprovalSdk } = vi.hoisted(() => ({ loadNativeApprovalSdk: vi.fn() }));
vi.mock('../src/adapter/gateway.js', () => ({ loadNativeApprovalSdk }));

// 探测结果在模块内缓存，每个用例都重新加载插件声明
async function loadPluginOnHost(supportsNativeApproval: boolean) {
  loadNativeApprovalSdk.mockReturnValue(supportsNativeApproval ? { capability: 'approval.native' } : null);
  vi.resetModules();
  const { qqbotPlugin } = await import('../src/channel.js');
  return qqbotPlugin as Record<string, any>;
}

it('旧宿主上不声明原生审批能力', async () => {
  const plugin = await loadPluginOnHost(false);
  assert.equal(plugin.approvalCapability, undefined);
});

it('宿主支持原生审批时声明审批能力：由插件发卡，卡片发到触发审批的会话', async () => {
  const plugin = await loadPluginOnHost(true);
  const capability = plugin.approvalCapability;
  assert.deepEqual(capability.nativeRuntime.eventKinds, ['exec', 'plugin', 'system-agent']);
  assert.equal(capability.native.describeDeliveryCapabilities().preferredSurface, 'origin');
  assert.equal(capability.delivery.shouldSuppressForwardingFallback(), true);
});

// 只捕获插件交给发送层的参数，不真正发送
const { sendMediaCalls } = vi.hoisted(() => ({
  sendMediaCalls: [] as Array<{ mediaKind?: string }>,
}));
vi.mock('../src/outbound/media-send.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/outbound/media-send.js')>()),
  sendMedia: vi.fn(async (params: { mediaKind?: string }) => {
    sendMediaCalls.push({ mediaKind: params.mediaKind });
    return { messageId: 'sent' };
  }),
}));

beforeEach(() => {
  sendMediaCalls.length = 0;
});

function sendMediaContext(mediaUrl: string, audioAsVoice?: boolean): SendMediaContext {
  return {
    to: 'qqbot:c2c:u1',
    mediaUrl,
    accountId: 'acc',
    ...(audioAsVoice === undefined ? {} : { audioAsVoice }),
    cfg: {} as OpenClawConfig,
  };
}

it('宿主标记为语音的媒体向 sendMedia 传入 voice 类型', async () => {
  await qqbotPlugin.outbound?.sendMedia?.(sendMediaContext('/tmp/voice---1.pcm', true));
  assert.deepEqual(sendMediaCalls, [{ mediaKind: 'voice' }]);
});

it('宿主没有标记语音时不指定类型，交给 sendMedia 按扩展名推断', async () => {
  await qqbotPlugin.outbound?.sendMedia?.(sendMediaContext('/tmp/a.mp3'));
  await qqbotPlugin.outbound?.sendMedia?.(sendMediaContext('/tmp/a.mp3', false));
  assert.deepEqual(sendMediaCalls, [{ mediaKind: undefined }, { mediaKind: undefined }]);
});

it('带语音标记的回复里，图片和视频不按语音发送', async () => {
  await qqbotPlugin.outbound?.sendMedia?.(sendMediaContext('/tmp/a.png', true));
  await qqbotPlugin.outbound?.sendMedia?.(sendMediaContext('https://example.com/a.mp4', true));
  assert.deepEqual(sendMediaCalls, [{ mediaKind: undefined }, { mediaKind: undefined }]);
});

// ── 配对适配器 ──

const { sendTextCalls } = vi.hoisted(() => ({
  sendTextCalls: [] as Array<{ to: string; text: string; accountId?: string }>,
}));
vi.mock('../src/outbound/outbound-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/outbound/outbound-service.js')>()),
  sendText: vi.fn(async (params: { to: string; text: string; accountId?: string }) => {
    sendTextCalls.push({ to: params.to, text: params.text, accountId: params.accountId });
    return { messageId: 'sent' };
  }),
}));

it('声明配对适配器，供宿主列出配对通道和发送审批通知', () => {
  assert.equal(qqbotPlugin.pairing?.idLabel, 'qqbotOpenId');
});

it('配对条目按 allowFrom 口径归一化', () => {
  assert.equal(qqbotPlugin.pairing?.normalizeAllowEntry?.(' qqbot:e4f5a6b7 '), 'E4F5A6B7');
});

it('审批通过后向用户私聊发送通过提示', async () => {
  sendTextCalls.length = 0;
  await qqbotPlugin.pairing?.notifyApproval?.({
    cfg: { channels: { qqbot: { appId: 'app' } } } as OpenClawConfig,
    id: 'E4F5A6B7C8D9012345678901ABCDEF01',
  });
  assert.deepEqual(sendTextCalls, [{
    to: 'qqbot:c2c:E4F5A6B7C8D9012345678901ABCDEF01',
    text: '✅ OpenClaw access approved. Send a message to start chatting.',
    accountId: 'default',
  }]);
});
