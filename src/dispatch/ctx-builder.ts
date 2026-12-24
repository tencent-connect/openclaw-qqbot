/**
 * ctxPayload 构建器
 *
 * 与内置版 outbound-dispatch.ts:buildCtxPayload 对齐，
 * 将 SDK 消息数据转换为 OpenClaw 框架标准的入站上下文。
 */
import type { MiddlewareContext, QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import type { ResolvedQQBotAccount } from '../types.js';
import type { AssembledBody } from './body-assembler.js';
import type { OpenClawInboundMessage } from './envelope-builder.js';
import type { RuntimeAdapters } from '../adapter/resolve.js';
import { isPolicyAdmin } from '../auth/admin-allowlist.js';

export interface CtxPayloadParams {
  assembled: AssembledBody;
  envelope: OpenClawInboundMessage;
  route: { sessionKey: string; accountId: string; agentId?: string };
  msg: QQBotInboundMessage;
  ctx: MiddlewareContext;
  adapters: RuntimeAdapters;
}

export function buildCtxPayload(params: CtxPayloadParams): any {
  const { assembled, envelope, route, msg, ctx, adapters } = params;

  const isSlashCommand = /^\//.test(assembled.rawBody ?? '');
  // 命令授权声明必须是真实判定：仅管理名单内的发送者才算已授权
  // （宿主 commands.ownerAllowFrom 的适用条目，或 allowFrom 的显式名单）。
  // 到达这里的都是未被插件斜杠命令注册表匹配的命令，由宿主按该声明决定是否执行。
  const commandAuthorized = isSlashCommand
    && isPolicyAdmin((ctx.state as any)?.policy, envelope.senderId);
  const convKind = envelope.chatScope === 'group' ? 'group' : 'direct';
  const peerId = convKind === 'group'
    ? (envelope.groupId ?? envelope.senderId)
    : envelope.senderId;
  const groupId = convKind === 'group' ? envelope.groupId : undefined;

  const processed = ctx.state.processedAttachments as any;
  // 路径和类型先配对再过滤，避免前面的非语音附件让下标错位
  const voiceMedia = ((processed?.localMediaPaths ?? []) as string[]).flatMap(
    (localPath: string, i: number) => {
      const contentType = processed.localMediaTypes?.[i] as string | undefined;
      return contentType?.startsWith('audio/') ? [{ localPath, contentType }] : [];
    },
  );
  const voiceUrls = processed?.remoteMediaUrls?.filter((_: string, i: number) =>
    processed.remoteMediaUrls?.[i]?.startsWith?.('audio/')) ?? [];

  // 传给模型的媒体：被引用消息的附件在前，当前消息的附件在后
  const quotedAttachments = ctx.state.quotedAttachments as
    | { localMediaPaths?: string[]; localMediaTypes?: string[]; remoteMediaUrls?: string[] }
    | undefined;
  const mediaPaths = [...(quotedAttachments?.localMediaPaths ?? []), ...(processed?.localMediaPaths ?? [])];
  const mediaTypes = [...(quotedAttachments?.localMediaTypes ?? []), ...(processed?.localMediaTypes ?? [])];
  const mediaUrls = [...(quotedAttachments?.remoteMediaUrls ?? []), ...(processed?.remoteMediaUrls ?? [])];

  const msgTimestamp = (msg as any).timestamp ?? (msg as any).Timestamp;

  return adapters.buildInboundContext?.({
    channel: 'qqbot',
    accountId: route.accountId,
    provider: 'qqbot',
    surface: 'qqbot',
    messageId: envelope.messageId,
    timestamp: msgTimestamp ? new Date(msgTimestamp).getTime() : Date.now(),
    from: envelope.targetId,
    sender: { id: envelope.senderId, name: envelope.senderName },
    conversation: {
      kind: convKind,
      id: peerId,
      label: assembled.systemPrompt,
    },
    message: {
      body: assembled.webBody,
      bodyForAgent: assembled.agentBody,
      rawBody: assembled.rawBody,
      commandBody: assembled.rawBody,
    },
    route: {
      agentId: route.agentId ?? 'default',
      routeSessionKey: route.sessionKey,
      accountId: route.accountId,
    },
    reply: {
      to: envelope.targetId,
      replyToId: envelope.messageId,
      originatingTo: envelope.targetId,
    },
    access: {
      commands: { authorized: commandAuthorized },
    },
    command: isSlashCommand
      ? { kind: 'text-slash' as const, body: assembled.rawBody!, authorized: commandAuthorized }
      : undefined,
    media: voiceMedia.length > 0
      ? voiceMedia.map((m, i: number) => ({
          contentType: m.contentType,
          localPath: m.localPath,
          url: voiceUrls[i],
        }))
      : voiceUrls.length > 0
        ? voiceUrls.map((u: string) => ({ contentType: 'audio/wav', url: u }))
        : undefined,
    supplemental: {
      // quote 描述用户引用的那条消息；机器人回复的锚点仍是 reply.replyToId（当前消息）
      quote: envelope.quote
        ? {
            id: envelope.quote.id,
            body: envelope.quote.content,
            sender: envelope.quote.senderId,
            isQuote: true,
            // 被引用的消息是不是机器人自己发的
            isSelf: envelope.quote.isSelf,
          }
        : undefined,
      groupSystemPrompt: envelope.systemPrompt,
    },
    extra: {
      ...(isSlashCommand ? { CommandSource: 'text' } : {}),
      ...(groupId ? { QQGroupOpenid: groupId } : {}),
      ...(mediaPaths.length
        ? {
            MediaPaths: mediaPaths,
            MediaPath: mediaPaths[0],
            MediaTypes: mediaTypes,
            MediaType: mediaTypes[0],
          }
        : {}),
      ...(mediaUrls.length
        ? {
            MediaUrls: mediaUrls,
            MediaUrl: mediaUrls[0],
          }
        : {}),
    },
  });
}
