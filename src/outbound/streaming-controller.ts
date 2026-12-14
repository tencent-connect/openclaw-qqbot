/**
 * QQ Bot 流式消息控制器
 *
 * 核心约束：QQ 流式 API 替换模式下，已下发文本的**前缀不可变更**，草稿只能向后追加。
 *
 * 因此草稿只承担「预览」职责，最终正文以宿主 deliver 的文本为准：
 * - onPartialReply(text)：累计文本。能接在当前草稿后面就追加，接不上就停止追加（已发送的草稿不改写）。
 * - absorbBlock(text)：文本块投递。宿主会把一条回复拆成多块依次投递；草稿里已经有这段文本则无需再发，
 *   接在草稿后面的部分补进草稿。
 * - settle(finalText)：回合收尾时与最终正文对账，返回还需要静态发送的内容。
 * - endSegment / finalize：结束当前草稿，下一段文本另开草稿。
 *
 * 状态机：
 *   IDLE → (first chunk) → STREAMING → (finalize) → DONE
 *                                      → (send error) → FAILED（之后全部走静态消息）
 */

import type { ReplyTarget, StreamSession } from '@tencent-connect/qqbot-nodejs';
import type { PluginLogger } from '../utils/plugin-logger.js';
import type { QQBotGateway } from '../gateway/qqbot-gateway.js';

// ── 类型 ──

export type StreamingPhase = 'idle' | 'streaming' | 'done' | 'failed';

/** 草稿与最终正文对账后，仍需静态发送的内容。 */
export type StreamSettlement =
  | { kind: 'none' }
  | { kind: 'tail'; text: string }
  | { kind: 'static'; text: string };

/** 文本块暂时没在草稿里找到时，等待草稿追上的最长时间 */
const BLOCK_WAIT_MS = 1_000;
const BLOCK_POLL_MS = 100;

export interface StreamingControllerDeps {
  gateway: QQBotGateway;
  target: ReplyTarget;
  accountId: string;
  replyToId: string;
  log?: PluginLogger;
}

/** 进行中的草稿：已经交给 QQ 的文本，以及它是否已与最新文本对不上。 */
type OpenDraft = {
  text: string;
  diverged: boolean;
};

// ── 控制器 ──

export class StreamingController {
  private phase: StreamingPhase = 'idle';
  private session: StreamSession | null = null;

  /** 进行中的草稿；为 null 表示当前没有可追加的草稿 */
  private open: OpenDraft | null = null;

  /** 用户已经看到的内容：已结束的草稿与已静态发送的文本，按顺序排列 */
  private readonly shownSegments: string[] = [];

  /** 已成功交给 QQ 的分片数 */
  private sentChunkCount = 0;

  /** 串行队列 */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: StreamingControllerDeps) {}

  // ── 公共访问器 ──

  get currentPhase(): StreamingPhase { return this.phase; }

  /** 是否已成功发送至少一个流式分片 */
  get hasSentChunks(): boolean { return this.sentChunkCount > 0; }

  /** 失败或已收尾：不再接受新的草稿，剩余内容全部走静态消息 */
  get isTerminal(): boolean {
    return this.phase === 'done' || this.phase === 'failed';
  }

  /**
   * 用户是否已经在草稿或已发送的消息里看到这段文本。
   * 比对忽略空白和反引号：宿主投递的文本块会做 Markdown 规范化（例如把缩进的内容改写成反引号围栏），
   * 与流式分片不逐字相同。
   * - 进行中的草稿是一条连续的正文，宿主会把同一条回复拆成多个文本块依次投递：
   *   文本块落在草稿里的任何位置都算已展示。
   * - 已结束的段落各自是一条完整消息：只有整段等于它、或以它开头时才算展示过。
   */
  isTextVisible(text: string): boolean {
    const needle = skeleton(text);
    if (!needle) return false;
    const draft = this.open?.text;
    if (draft && skeleton(draft).includes(needle)) return true;
    return this.shownSegments.some((segment) => {
      const shown = skeleton(segment);
      return shown === needle || shown.startsWith(needle);
    });
  }

  /** 草稿是否仍在接收流式分片：此时草稿可能比文本块晚到。 */
  private isDraftActive(): boolean {
    return this.phase === 'streaming' && !!this.open && !this.open.diverged;
  }

  // ── 入口 ──

  onPartialReply(text: string): Promise<void> {
    this.chain = this.chain.then(() => this.handleChunk(text)).catch((err) => {
      this.logError('onPartialReply', err);
    });
    return this.chain as Promise<void>;
  }

  /** 结束当前草稿并保留其内容；宿主开始新的 assistant 消息或回合结束时调用。 */
  endSegment(reason: string): Promise<void> {
    this.chain = this.chain.then(() => this.closeDraft(reason)).catch((err) => {
      this.logError('endSegment', err);
    });
    return this.chain as Promise<void>;
  }

  /**
   * 处理宿主投递的文本块。返回 true 表示这段文本用户已经看到，调用方不必再发。
   * 草稿还没展示到这段文本、但这段文本接在草稿后面时，把它补进草稿。
   * 草稿不在这里结束：同一条回复的后续文本块和流式分片还会接着用它。
   * 草稿仍在接收分片而暂时没找到这段文本时，最多等待 BLOCK_WAIT_MS 让草稿追上，再决定是否静态发送。
   */
  absorbBlock(text: string): Promise<boolean> {
    const run = async () => {
      let visible = await this.checkBlock(text);
      for (let waited = 0; !visible && waited < BLOCK_WAIT_MS && this.isDraftActive(); waited += BLOCK_POLL_MS) {
        await sleep(BLOCK_POLL_MS);
        visible = await this.checkBlock(text);
      }
      if (!visible) this.deps.log?.info(`block not in draft chars=${text.length}, sending as static message`);
      return visible;
    };
    return run().catch((err) => {
      this.logError('absorbBlock', err);
      return false;
    });
  }

  /** 在串行队列里执行一次文本块判定。 */
  private checkBlock(text: string): Promise<boolean> {
    const run = async () => {
      if (this.isTextVisible(text)) {
        this.deps.log?.info(`block shown in draft chars=${text.length}`);
        return true;
      }
      if (this.isTerminal || !this.open || this.open.diverged) return false;
      if (!isPrefixOf(this.open.text, text)) return false;
      await this.pushText(extendText(this.open.text, text));
      if (!this.isTextVisible(text)) return false;
      this.deps.log?.info(`block appended to draft chars=${text.length}`);
      return true;
    };
    this.chain = this.chain.then(run).catch((err) => {
      this.logError('absorbBlock', err);
      return false;
    });
    return this.chain as Promise<boolean>;
  }

  /**
   * 用最终正文对账。会把能接上的正文补进草稿并结束草稿，然后告诉调用方还缺什么。
   * - none：正文已完整展示
   * - tail：用户已看到正文的开头，只需补发剩余部分
   * - static：草稿内容与正文对不上，需要完整发送正文
   */
  settle(finalText: string): Promise<StreamSettlement> {
    const run = async (): Promise<StreamSettlement> => {
      const open = this.open;
      if (finalText && open && !open.diverged && !this.isTerminal && isPrefixOf(open.text, finalText)) {
        await this.pushText(extendText(open.text, finalText));
        if (!this.isTerminal) {
          await this.closeDraft('final');
          this.deps.log?.info(`final text shown in draft chars=${finalText.length}`);
          return { kind: 'none' };
        }
      }
      await this.closeDraft('final');
      return this.compareWithShown(finalText);
    };
    this.chain = this.chain.then(run).catch((err) => {
      this.logError('settle', err);
      return { kind: 'static', text: finalText } as StreamSettlement;
    });
    return this.chain as Promise<StreamSettlement>;
  }

  /** 记录一段已静态发送的文本，供后续对账使用。 */
  noteShownText(text: string): void {
    if (text) this.shownSegments.push(text);
  }

  /** 回合结束：结束当前草稿。 */
  finalize(): Promise<void> {
    this.chain = this.chain.then(() => this.handleFinalize()).catch((err) => {
      this.logError('finalize', err);
      this.transition('failed', 'finalize_error');
    });
    return this.chain as Promise<void>;
  }

  async abort(reason?: string): Promise<void> {
    if (this.isTerminal) return;
    this.deps.log?.warn(`aborting stream reason=${reason ?? 'manual'} sent=${this.sentChunkCount}`);
    await this.closeDraft(`abort:${reason ?? 'manual'}`);
    this.transition('failed', `abort:${reason ?? 'manual'}`);
  }

  // ── 核心逻辑 ──

  private async handleChunk(text: string): Promise<void> {
    if (this.isTerminal || !text) return;

    // 没有进行中的草稿 → 新开一段
    if (!this.open) {
      this.open = { text: '', diverged: false };
      await this.pushText(text);
      return;
    }

    // 已与最新文本对不上：已发送的草稿不能改写，停止追加，等文本块或最终正文再对账
    if (this.open.diverged) return;

    if (!isPrefixOf(this.open.text, text)) {
      this.open.diverged = true;
      this.deps.log?.info(`draft diverged: shown=${this.open.text.length} chunk=${text.length}, holding updates`);
      return;
    }

    await this.pushText(extendText(this.open.text, text));
  }

  private async handleFinalize(): Promise<void> {
    if (this.isTerminal) return;
    await this.closeDraft('finalize');
    this.transition('done', 'finalize');
  }

  /** 把 text 交给当前草稿；text 必须以草稿已有内容开头。 */
  private async pushText(text: string): Promise<void> {
    const draft = this.open;
    if (!draft || draft.text === text) return;
    if (!this.session) {
      this.session = this.deps.gateway.openStream(this.deps.target, this.deps.replyToId);
      this.transition('streaming', 'first_chunk');
      this.deps.log?.info(`stream opened (firstChunk=${text.length})`);
    }
    try {
      await this.session.update(text);
      draft.text = text;
      this.sentChunkCount++;
    } catch (err) {
      this.deps.log?.error(`update failed (len=${text.length}): ${err instanceof Error ? err.message : String(err)}`);
      this.session = null;
      this.transition('failed', 'update_error');
    }
  }

  /** 结束当前草稿：发送结束帧，并把它的内容记为已展示。 */
  private async closeDraft(reason: string): Promise<void> {
    const draft = this.open;
    if (!draft) return;
    this.open = null;
    if (this.session) {
      this.deps.log?.info(`completing stream (sent=${this.sentChunkCount} chars=${draft.text.length} reason=${reason})`);
      try {
        await this.session.complete();
      } catch (err) {
        this.deps.log?.error(`complete failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.session = null;
    }
    if (draft.text) this.shownSegments.push(draft.text);
  }

  /**
   * 正文是否完整包含在用户已看到的内容里：整段正文连续出现在已展示的消息中。
   * 宿主按块投递时，正文可能与某一段相同，也可能只是某一段中间的一块。
   */
  private isFullyShown(finalText: string): boolean {
    const needle = skeleton(finalText);
    if (!needle) return true;
    return skeleton(this.shownSegments.join('\n')).includes(needle);
  }

  private compareWithShown(finalText: string): StreamSettlement {
    if (!finalText.trim()) return { kind: 'none' };
    if (this.isFullyShown(finalText)) {
      this.deps.log?.info(`final text already shown chars=${finalText.length}`);
      return { kind: 'none' };
    }

    // 用户已看到内容的结尾构成正文的开头时，只需补发剩余部分；匹配得越完整，补发越少
    let consumed: number | null = null;
    for (let start = 0; start < this.shownSegments.length; start++) {
      const head = this.shownSegments.slice(start).join('\n');
      const matched = matchPrefixIgnoringWhitespace(finalText, head);
      if (matched !== null && matched > (consumed ?? 0)) consumed = matched;
    }
    if (consumed === null) {
      const shown = this.visibleText().length;
      this.deps.log?.info(`draft differs from final text: shown=${shown} final=${finalText.length}, sending full text`);
      return { kind: 'static', text: finalText };
    }
    const tail = finalText.slice(consumed);
    if (!tail.trim()) return { kind: 'none' };
    this.deps.log?.info(`sending final tail chars=${tail.length} consumed=${consumed} final=${finalText.length}`);
    return { kind: 'tail', text: tail };
  }

  private visibleText(): string {
    return [...this.shownSegments, this.open?.text ?? ''].join('\n');
  }

  private logError(step: string, err: unknown): void {
    this.deps.log?.error(`${step} error: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── 状态机 ──

  private transition(next: StreamingPhase, reason: string): void {
    if (this.phase === next) return;
    this.deps.log?.info(`phase: ${this.phase} → ${next} (${reason})`);
    this.phase = next;
  }
}

/** 比对用的文本骨架：去掉空白和反引号，容忍宿主对文本块做的 Markdown 规范化。 */
function skeleton(text: string): string {
  return text.replace(/[\s`]/g, '');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** incoming 是否以 accepted 为开头（忽略空白差异） */
function isPrefixOf(accepted: string, incoming: string): boolean {
  if (!accepted) return true;
  return matchPrefixIgnoringWhitespace(incoming, accepted) !== null;
}

/**
 * 在 text 中按顺序匹配 shown 的全部非空白字符（两边的空白差异忽略）。
 * 匹配成功返回 text 中被消耗到的位置，失败返回 null。
 */
function matchPrefixIgnoringWhitespace(text: string, shown: string): number | null {
  let i = 0;
  let j = 0;
  while (j < shown.length) {
    if (/\s/.test(shown[j])) {
      while (j < shown.length && /\s/.test(shown[j])) j++;
      while (i < text.length && /\s/.test(text[i])) i++;
      continue;
    }
    if (i >= text.length || text[i] !== shown[j]) return null;
    i++;
    j++;
  }
  return i;
}

/**
 * accepted 已经发出，不能改动：返回「以 accepted 原文开头、内容等于 incoming」的文本。
 * 两者只在空白上有差异时（宿主会裁剪空白），按忽略空白匹配到的位置截取新增部分。
 */
function extendText(accepted: string, incoming: string): string {
  if (incoming.startsWith(accepted)) return incoming;
  const consumed = matchPrefixIgnoringWhitespace(incoming, accepted) ?? 0;
  return accepted + incoming.slice(consumed);
}

// ── 入口判断 ──

import type { ResolvedQQBotAccount } from '../types.js';

export function shouldUseStreaming(
  account: ResolvedQQBotAccount,
  targetScope: 'c2c' | 'group' | 'channel',
): boolean {
  if (targetScope !== 'c2c') return false;
  const streaming = account.config?.streaming;
  if (typeof streaming === 'boolean') return streaming;
  if (streaming && typeof streaming === 'object') {
    return (streaming as any).mode !== 'off';
  }
  return false;
}
