/**
 * 出站投递车道：static-blocks 与 native-stream 同时只跑一条。
 *
 * kind=block 文本：草稿已经展示的内容不重复发，否则立即发。
 * kind=tool 只转发新媒体。
 * kind=final 先与草稿对账：正文已完整展示则不再发；缺结尾补结尾；对不上则完整发送。
 */
import type { PluginLogger } from '../utils/plugin-logger.js';
import { formatLogTextPreview } from '../utils/log-text-preview.js';
import type {
  DeliverContext,
  DeliverInfo,
  DeliverPayload,
} from '../outbound/deliver-pipeline.js';
import type { StreamSettlement } from '../outbound/streaming-controller.js';

/** 草稿流对投递层暴露的能力（由 StreamingController 实现）。 */
export type StreamTextOwner = {
  /** 处理宿主投递的文本块；返回 true 表示用户已经在草稿里看到这段文本。 */
  absorbBlock: (text: string) => Promise<boolean>;
  /** 用最终正文对账，返回仍需静态发送的内容。 */
  settle: (finalText: string) => Promise<StreamSettlement>;
  /** 记录一段已静态发送的文本。 */
  noteShownText: (text: string) => void;
};

export type DispatchDeliverState = {
  ctx: DeliverContext;
  streamingController: StreamTextOwner | null;
  deliveredMediaUrls: Set<string>;
  deliveredTexts: Set<string>;
  log?: PluginLogger;
  deliverReply: (
    payload: DeliverPayload,
    info: DeliverInfo | undefined,
    ctx: DeliverContext,
  ) => Promise<void>;
};

export async function deliverDispatchPayload(
  payload: DeliverPayload,
  info: DeliverInfo | undefined,
  state: DispatchDeliverState,
): Promise<void> {
  const kind = info?.kind;
  const text = payload.text?.trim() ?? '';
  const hasMedia = !!(payload.mediaUrl || payload.mediaUrls?.length);
  const sendReply = state.deliverReply;
  const stream = state.streamingController;
  state.log?.debug(
    `deliver kind=${kind ?? 'none'} textLen=${text.length} voice=${!!payload.audioAsVoice} media=${hasMedia}${formatLogTextPreview(text)}`,
  );

  if (kind === 'tool') {
    await forwardMediaUrls(payload, state);
    return;
  }

  if (kind === 'block') {
    if (payload.audioAsVoice) {
      await sendReply(payload, info, state.ctx);
      if (text) state.deliveredTexts.add(text);
      return;
    }
    await forwardMediaUrls(payload, state);
    if (!text) return;
    // 草稿已经在展示这段文本（或已把它补进草稿），不重复发
    if (stream && await stream.absorbBlock(text)) return;
    if (state.deliveredTexts.has(text)) return;
    await sendReply({ text }, info, state.ctx);
    state.deliveredTexts.add(text);
    stream?.noteShownText(text);
    return;
  }

  let textToSend = text;
  if (stream && text) {
    const settlement = await stream.settle(text);
    if (settlement.kind === 'none') {
      await forwardMediaUrls(payload, state);
      return;
    }
    textToSend = settlement.text;
  }

  if (textToSend && state.deliveredTexts.has(textToSend) && !hasMedia && !payload.audioAsVoice) {
    return;
  }

  const filteredPayload = filterDeliveredMedia(payload, state.deliveredMediaUrls);
  const payloadToSend = textToSend && state.deliveredTexts.has(textToSend)
    ? { ...filteredPayload, text: undefined }
    : { ...filteredPayload, text: textToSend || undefined };
  await sendReply(payloadToSend, info, state.ctx);
  if (textToSend) {
    state.deliveredTexts.add(textToSend);
    stream?.noteShownText(textToSend);
  }
  for (const u of payloadToSend.mediaUrls ?? []) state.deliveredMediaUrls.add(u);
  if (payloadToSend.mediaUrl) state.deliveredMediaUrls.add(payloadToSend.mediaUrl);
}

export async function deliverDispatchPayloadSafe(
  payload: DeliverPayload,
  info: DeliverInfo | undefined,
  state: DispatchDeliverState,
): Promise<void> {
  try {
    await deliverDispatchPayload(payload, info, state);
  } catch (err) {
    state.log?.error(`deliver error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function forwardMediaUrls(
  payload: DeliverPayload,
  state: DispatchDeliverState,
): Promise<void> {
  const urls: string[] = [];
  if (payload.mediaUrls?.length) urls.push(...payload.mediaUrls);
  if (payload.mediaUrl && !urls.includes(payload.mediaUrl)) urls.push(payload.mediaUrl);
  const newUrls = urls.filter((u) => !state.deliveredMediaUrls.has(u));
  for (const url of newUrls) {
    try {
      await state.ctx.sendMedia(state.ctx.qualifiedTarget, url, { text: '' });
      state.deliveredMediaUrls.add(url);
    } catch (err) {
      state.log?.error(`media forward failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function filterDeliveredMedia(
  payload: DeliverPayload,
  delivered: Set<string>,
): DeliverPayload {
  if (delivered.size === 0) return payload;
  return {
    ...payload,
    mediaUrl: payload.mediaUrl && !delivered.has(payload.mediaUrl) ? payload.mediaUrl : undefined,
    mediaUrls: payload.mediaUrls?.filter((u) => !delivered.has(u)),
  };
}
