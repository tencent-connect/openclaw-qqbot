/**
 * 出站投递车道：static-blocks 与 native-stream 同时只跑一条。
 *
 * kind=block 文本：草稿已经展示的内容不重复发，否则立即发。
 * kind=tool 只转发新媒体；宿主的提问（ask_user）也走这个类型，照常发出。
 * kind=final 先与草稿对账：正文已完整展示则不再发；缺结尾补结尾；对不上则完整发送。
 */
import type { PluginLogger } from '../utils/plugin-logger.js';
import { formatLogTextPreview } from '../utils/log-text-preview.js';
import type {
  DeliverContext,
  DeliverInfo,
  DeliverOutcome,
  DeliverPayload,
} from '../outbound/deliver-pipeline.js';
import type { StreamSettlement } from '../outbound/streaming-controller.js';
import {
  buildQuestionKeyboard,
  formatQuestionText,
  isAskUserPrompt,
  readQuestionPrompt,
  type QuestionPrompt,
} from '../features/question-buttons.js';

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
  ) => Promise<DeliverOutcome | void>;
};

const NOT_VISIBLE: DeliverOutcome = { visibleReplySent: false };

/**
 * 投递一条回复。返回 { visibleReplySent: false } 表示发送失败，宿主会按“未送达”处理；
 * 其余情况不返回值，宿主按“已投递”处理。
 */
export async function deliverDispatchPayload(
  payload: DeliverPayload,
  info: DeliverInfo | undefined,
  state: DispatchDeliverState,
): Promise<DeliverOutcome | void> {
  const kind = info?.kind;
  const text = payload.text?.trim() ?? '';
  const hasMedia = !!(payload.mediaUrl || payload.mediaUrls?.length);
  const sendReply = state.deliverReply;
  const stream = state.streamingController;
  state.log?.debug(
    `deliver kind=${kind ?? 'none'} textLen=${text.length} voice=${!!payload.audioAsVoice} media=${hasMedia}${formatLogTextPreview(text)}`,
  );

  // 宿主把 ask_user 的提问放在工具进度里交付，这类提问要发出去；其他工具进度只转发新媒体
  const isQuestion = isAskUserPrompt(payload);
  if (kind === 'tool' && !isQuestion) {
    return notVisibleIfAllMediaFailed(await forwardMediaUrls(payload, state));
  }

  // 提问带选项按钮时，文字和按钮一起发出，不经过流式草稿；提问不带媒体
  const question = readQuestionPrompt(payload);
  if (question && state.ctx.sendTextWithButtons) {
    return deliverQuestionPrompt(question, text, info, state);
  }
  // 没有按钮的提问（一次问多道题、多选）直接按文字发出，不经过流式草稿；正文里带着编号的选项列表
  if (isQuestion) {
    return deliverQuestionText(text, info, state);
  }

  if (kind === 'block') {
    if (payload.audioAsVoice) {
      const outcome = await sendReply(payload, info, state.ctx);
      if (isNotVisible(outcome)) return outcome;
      if (text) state.deliveredTexts.add(text);
      return;
    }
    const media = await forwardMediaUrls(payload, state);
    if (!text) return notVisibleIfAllMediaFailed(media);
    // 草稿已经在展示这段文本（或已把它补进草稿），不重复发；文字已可见，图片失败不改变可见结果
    if (stream && await stream.absorbBlock(text)) return;
    if (state.deliveredTexts.has(text)) return;
    const outcome = await sendReply({ text }, info, state.ctx);
    // 文字没发出去但图片已经发出时，用户已经看到回复
    if (isNotVisible(outcome)) return media.sent > 0 ? undefined : outcome;
    state.deliveredTexts.add(text);
    stream?.noteShownText(text);
    return;
  }

  let textToSend = text;
  if (stream && text) {
    const settlement = await stream.settle(text);
    if (settlement.kind === 'none') {
      return notVisibleIfAllMediaFailed(await forwardMediaUrls(payload, state));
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
  const outcome = await sendReply(payloadToSend, info, state.ctx);
  if (isNotVisible(outcome)) return outcome;
  if (textToSend) {
    state.deliveredTexts.add(textToSend);
    stream?.noteShownText(textToSend);
  }
  for (const u of payloadToSend.mediaUrls ?? []) state.deliveredMediaUrls.add(u);
  if (payloadToSend.mediaUrl) state.deliveredMediaUrls.add(payloadToSend.mediaUrl);
}

function isNotVisible(outcome: DeliverOutcome | void): boolean {
  return !!outcome && outcome.visibleReplySent === false;
}

/** 按文字发出一条没有按钮的提问；编号改成便于阅读的写法 */
async function deliverQuestionText(
  text: string,
  info: DeliverInfo | undefined,
  state: DispatchDeliverState,
): Promise<DeliverOutcome | void> {
  const body = formatQuestionText(text);
  if (!body) return;
  const outcome = await state.deliverReply({ text: body }, info, state.ctx);
  if (isNotVisible(outcome)) return outcome;
  state.deliveredTexts.add(body);
  state.streamingController?.noteShownText(body);
}

/** 发出一条提问消息；没有发出去时上报未送达，由宿主按未送达处理 */
async function deliverQuestionPrompt(
  question: QuestionPrompt,
  text: string,
  info: DeliverInfo | undefined,
  state: DispatchDeliverState,
): Promise<DeliverOutcome | void> {
  const { ctx } = state;
  const send = ctx.sendTextWithButtons!;
  const sendReply = state.deliverReply;
  // 带按钮发出时用 presentation 里的文字；取不到时退回宿主写在 text 里的完整文字
  const body = question.text.trim() || text;
  // 按钮没发出去时退回普通文字；正文里带着编号的选项列表，用户可以按文字回答
  const sendWithoutButtons = () => sendReply({ text: formatQuestionText(text) || undefined }, info, state.ctx);
  let result: Awaited<ReturnType<typeof send>>;
  try {
    result = await send(ctx.qualifiedTarget, body, buildQuestionKeyboard(question.buttons));
  } catch (err) {
    state.log?.warn(`question sent without buttons id=${question.questionId}: ${err instanceof Error ? err.message : String(err)}`);
    return sendWithoutButtons();
  }
  if (result.error) {
    state.log?.warn(`question sent without buttons id=${question.questionId}: ${result.error}`);
    return sendWithoutButtons();
  }
  if (body) {
    state.deliveredTexts.add(body);
    state.streamingController?.noteShownText(body);
  }
  try {
    if (result.messageId) {
      await ctx.registerQuestionDelivery?.(question.questionId, result.messageId);
    }
  } catch (err) {
    state.log?.warn(`question delivery not registered id=${question.questionId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  state.log?.debug(
    `deliver question id=${question.questionId} buttons=${question.buttons.length}${formatLogTextPreview(body)}`,
  );
}

/** 有媒体需要发送且全部失败时，上报为用户不可见；没有待发送的媒体时不报告。 */
function notVisibleIfAllMediaFailed(media: { attempted: number; sent: number }): DeliverOutcome | void {
  return media.attempted > 0 && media.sent === 0 ? NOT_VISIBLE : undefined;
}

/** 转发 payload 里尚未发送过的媒体，返回尝试数量和发送成功的数量。 */
async function forwardMediaUrls(
  payload: DeliverPayload,
  state: DispatchDeliverState,
): Promise<{ attempted: number; sent: number }> {
  const urls: string[] = [];
  if (payload.mediaUrls?.length) urls.push(...payload.mediaUrls);
  if (payload.mediaUrl && !urls.includes(payload.mediaUrl)) urls.push(payload.mediaUrl);
  const newUrls = urls.filter((u) => !state.deliveredMediaUrls.has(u));
  let sent = 0;
  for (const url of newUrls) {
    try {
      const result = await state.ctx.sendMedia(state.ctx.qualifiedTarget, url, { text: '' });
      if (result?.error) {
        state.log?.error(`media forward failed: ${result.error}`);
        continue;
      }
      state.deliveredMediaUrls.add(url);
      sent += 1;
    } catch (err) {
      state.log?.error(`media forward failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { attempted: newUrls.length, sent };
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
