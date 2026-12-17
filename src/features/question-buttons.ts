/**
 * 用按钮向用户提问（宿主的 ask_user 工具）
 *
 * 模型调用 ask_user 提出单选问题时，宿主把问题交给通道：问题在正文里，选项在 presentation 的按钮块里，
 * 每个按钮带问题 ID 和选项值。这里把选项做成 QQ 的内嵌键盘按钮，用户点击后把答案交回宿主。
 * 谁可以回答由宿主判断：只有发起这一轮的用户点击才生效。
 */

import type { InlineKeyboard } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';

/** 按钮回调数据的前缀；完整格式是 ask:<问题 ID>:<选项序号> */
const BUTTON_DATA_PREFIX = 'ask:';

export type QuestionButton = {
  label: string;
  /** 点击时带回的回调数据 */
  data: string;
};

export type QuestionPrompt = {
  questionId: string;
  buttons: QuestionButton[];
  /** 带按钮发出时用的文字：presentation 里的标题和各个文字块 */
  text: string;
};

type QuestionPayload = {
  channelData?: unknown;
  presentation?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function normalizeOption(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * 是否是宿主的提问（ask_user）。宿主把提问放在工具进度里交付，类型是 tool，
 * 所以要先认这个标记，再决定是不是普通的工具进度。
 */
export function isAskUserPrompt(payload: QuestionPayload): boolean {
  return isRecord(payload.channelData) && isRecord(payload.channelData.askUser);
}

/** 行首的有序列表编号，例如 “1. 阅读” */
const ORDERED_ITEM = /^(\s*)(\d+)\.\s+(.*)$/;
/** 宿主在选项列表后面写的 “Other: reply with your own answer.” */
const OTHER_LINE = /^other\b\s*[:：]/i;

/**
 * 宿主写在提问开头的引导语，固定不变，不展示。
 * 宿主对回答的解析不依赖显示的文字，去掉不影响回答。
 */
const INTRO_EN = new Set(['Question for you:', 'Agent needs input:']);

/** 宿主写在提问里的固定说明，按整行原文匹配后换成中文 */
const GUIDANCE_ZH: Record<string, string> = {
  'Other: reply with your own answer.': '其他：也可以直接回复你自己的答案。',
  'Reply by number or question id. Use a declared option where choices are fixed.':
    '每道题都要回答，可以写编号，也可以直接写选项的文字。选项固定时，请从给定的选项中选。',
  'Reply with your answer.': '请直接回复你的答案。',
  'Reply with comma-separated option numbers or text, or your own answer.':
    '可以选多个，用英文逗号分隔；写编号或选项的文字都可以，也可以直接写你自己的答案。',
  'Reply with the number, the option text, or your own answer.':
    '可以回复编号、选项的文字，或者你自己的答案。',
  'Reply with the number or option text.': '可以回复编号或选项的文字。',
  'This channel may show your reply to other participants.': '你的回复可能被这个会话里的其他人看到。',
};

/** Markdown 的引用写法，引导文案用它显示成引用块 */
const QUOTE_PREFIX = '> ';

/**
 * 把宿主的固定英文说明换成中文，并用引用块显示；只替换整行完全相同的行，问题本身的内容不变。
 * 开头的引导语连同后面的空行一起去掉。
 * 引用块与前后的普通文字之间留一个空行，否则 QQ 会把相邻的文字行并进引用里。
 */
export function localizeQuestionText(text: string): string {
  const lines = text.split('\n');
  if (INTRO_EN.has(lines[0]?.trim() ?? '')) {
    lines.shift();
    while (lines[0]?.trim() === '') {
      lines.shift();
    }
  }
  const output: string[] = [];
  lines.forEach((line, index) => {
    const translated = GUIDANCE_ZH[line.trim()];
    if (!translated) {
      output.push(line);
      return;
    }
    const previous = output[output.length - 1] ?? '';
    if (previous.trim() !== '' && !previous.startsWith(QUOTE_PREFIX)) output.push('');
    output.push(`${QUOTE_PREFIX}${translated}`);
    const next = lines[index + 1];
    if (next !== undefined && next.trim() !== '' && !GUIDANCE_ZH[next.trim()]) output.push('');
  });
  return output.join('\n');
}

/**
 * 纯文字提问的显示写法，只影响显示，不影响宿主对回答的解析。
 * - 开头的引导语不展示，宿主的固定英文说明换成中文。
 * - QQ 会把全文里 “1. ” 开头的行连成一个列表并重新编号，所以选项写成 “1、”，每道题的选项都从 1 开始。
 * - 多道题的提问里，题目的序号与选项的序号写法相同，容易混淆，所以题目写成 “第1题：…”。
 * 题目行后面紧跟问题的文字；选项行后面是另一个选项，或者 “Other:” 那一行。宿主只在多道题时给题目编号。
 */
export function formatQuestionText(text: string): string {
  const lines = text.split('\n');
  const formatted = lines
    .map((line, index) => {
      const match = ORDERED_ITEM.exec(line);
      if (!match) return line;
      const [, indent, number, rest] = match;
      const previous = lines[index - 1]?.trim() ?? '';
      const next = lines[index + 1]?.trim() ?? '';
      const isQuestionTitle =
        OTHER_LINE.test(previous) ||
        (next !== '' && !ORDERED_ITEM.test(next) && !OTHER_LINE.test(next));
      return isQuestionTitle ? `${indent}第${number}题：${rest}` : `${indent}${number}、${rest}`;
    })
    .join('\n');
  return localizeQuestionText(formatted);
}

/**
 * 从宿主交给通道的回复里取出提问的问题 ID、选项按钮和提问文字；不是按钮提问时返回 undefined。
 */
export function readQuestionPrompt(payload: QuestionPayload): QuestionPrompt | undefined {
  const askUser = isRecord(payload.channelData) ? payload.channelData.askUser : undefined;
  if (!isRecord(askUser)) return undefined;
  const { questionId, optionValues } = askUser;
  if (typeof questionId !== 'string' || !questionId || !Array.isArray(optionValues)) return undefined;

  const optionIndexByValue = new Map<string, number>();
  optionValues.forEach((value, index) => {
    if (typeof value === 'string') optionIndexByValue.set(normalizeOption(value), index);
  });

  const buttons: QuestionButton[] = [];
  const presentation = isRecord(payload.presentation) ? payload.presentation : undefined;
  const blocks = presentation?.blocks;
  if (!Array.isArray(blocks)) return undefined;
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'buttons' || !Array.isArray(block.buttons)) continue;
    for (const button of block.buttons) {
      if (!isRecord(button) || !isRecord(button.action)) continue;
      const action = button.action;
      if (action.type !== 'question' || action.questionId !== questionId) continue;
      // “其他”（自己输入答案）的按钮不带选项值，不生成
      if (action.intent !== undefined || typeof action.optionValue !== 'string') continue;
      const optionIndex = optionIndexByValue.get(normalizeOption(action.optionValue));
      const label = typeof button.label === 'string' ? button.label.trim() : '';
      if (optionIndex === undefined || !label) continue;
      buttons.push({ label, data: `${BUTTON_DATA_PREFIX}${questionId}:${optionIndex}` });
    }
  }
  if (buttons.length === 0) return undefined;
  return { questionId, buttons, text: localizeQuestionText(readPresentationText(presentation, blocks)) };
}

/**
 * 带按钮发出时的文字：取 presentation 里的标题和各个文字块，每块之间空一行，宿主的固定说明换成中文。
 * 宿主写在 text 里的完整文字只在取不到这些内容时使用。
 */
function readPresentationText(presentation: Record<string, unknown> | undefined, blocks: unknown[]): string {
  const parts: string[] = [];
  const title = presentation?.title;
  if (typeof title === 'string' && title.trim()) parts.push(title.trim());
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type !== 'text' && block.type !== 'context') continue;
    if (typeof block.text !== 'string' || !block.text.trim()) continue;
    parts.push(block.text.trim());
  }
  return parts.join('\n\n');
}

/** 解析提问按钮的回调数据；不是提问按钮或格式不对时返回 undefined */
export function parseQuestionButtonData(
  data: string | undefined,
): { questionId: string; optionIndex: number } | undefined {
  if (!data?.startsWith(BUTTON_DATA_PREFIX)) return undefined;
  const body = data.slice(BUTTON_DATA_PREFIX.length);
  // 序号在最后一段，所以从右边分开
  const separator = body.lastIndexOf(':');
  const rawIndex = separator > 0 ? body.slice(separator + 1) : '';
  if (!/^\d+$/.test(rawIndex)) return undefined;
  return { questionId: body.slice(0, separator), optionIndex: Number(rawIndex) };
}

/** 内嵌键盘每行放的按钮数，与审批卡片一致 */
const BUTTONS_PER_ROW = 2;

/** 把选项做成内嵌键盘：每行放两个回调按钮 */
export function buildQuestionKeyboard(buttons: QuestionButton[]): InlineKeyboard {
  type Row = NonNullable<InlineKeyboard['content']>['rows'][number];
  const rows: Row[] = [];
  buttons.forEach((button, index) => {
    if (index % BUTTONS_PER_ROW === 0) rows.push({ buttons: [] } as Row);
    const row = rows[rows.length - 1];
    if (!row) return;
    row.buttons.push({
      id: `ask_${index}`,
      render_data: { label: button.label, visited_label: button.label, style: 1 },
      action: { type: 1, data: button.data, permission: { type: 2 } },
      // 同一组的按钮点一个后其余变灰，符合单选的语义
      group_id: 'question',
    } as (typeof row.buttons)[number]);
  });
  return { content: { rows } };
}

export type QuestionAnswerStatus = 'answered' | 'already-terminal' | 'denied' | 'failed';

/** 宿主用于接收提问答案的接口 */
type QuestionGatewayRuntime = {
  resolveOption: (params: Record<string, unknown>) => Promise<unknown>;
  registerChannelDelivery: (params: Record<string, unknown>) => void;
};

async function loadQuestionGatewayRuntime(): Promise<QuestionGatewayRuntime> {
  const module = await import('openclaw/plugin-sdk/question-gateway-runtime') as unknown as {
    questionGatewayRuntime: QuestionGatewayRuntime;
  };
  return module.questionGatewayRuntime;
}

/**
 * 向宿主登记一条已发出的提问消息。QQ 已发出的消息不能编辑，回答之后这条消息保持原样。
 */
export async function registerQuestionDelivery(params: {
  accountId: string;
  questionId: string;
  /** 提问消息在 QQ 里的消息 ID */
  messageId: string;
}): Promise<void> {
  const runtime = await loadQuestionGatewayRuntime();
  runtime.registerChannelDelivery({
    questionId: params.questionId,
    deliveryId: `qqbot:${params.accountId}:${params.questionId}:${params.messageId}`,
    finalize: async () => {},
  });
}

/**
 * 把用户点击的选项交给宿主。
 * 宿主按点击的人判断能不能回答：不是发起这一轮的用户时返回 denied；问题已经结束返回 already-terminal。
 */
export async function resolveQuestionAnswer(params: {
  cfg: unknown;
  accountId: string;
  /** 点击按钮的用户 */
  senderId: string;
  questionId: string;
  optionIndex: number;
  /** 交答案时出错的话记在这里 */
  log?: PluginLogger;
}): Promise<QuestionAnswerStatus> {
  try {
    const runtime = await loadQuestionGatewayRuntime();
    const result = await runtime.resolveOption({
      cfg: params.cfg,
      questionId: params.questionId,
      optionIndex: params.optionIndex,
      version: 2,
      caller: { channelId: 'qqbot', accountId: params.accountId, senderId: params.senderId },
      clientDisplayName: `QQ question (${params.accountId})`,
    }) as { status?: unknown };
    if (result.status === 'answered' || result.status === 'already-terminal' || result.status === 'denied') {
      return result.status;
    }
    params.log?.warn(`[question] unexpected result id=${params.questionId} status=${String(result.status)}`);
    return 'failed';
  } catch (err) {
    params.log?.warn(`[question] answer not submitted id=${params.questionId}: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}
