/**
 * 入站附件处理中间件
 *
 * 处理入站消息中的语音/图片/视频附件，以及被引用消息的附件：
 * - 语音：下载 → SILK转WAV → STT转文字 → 写入 ctx.state.processedAttachments
 * - 图片：下载到本地（失败时回退 URL）
 * - 被引用消息的附件：取引用事件自带的附件，同样处理后单独写入 ctx.state.quotedAttachments
 * - 其他：标记为附件描述
 *
 * 插入位置：quoteRef 之后、envelopeFormatter 之前
 *
 * ctx.state.processedAttachments 只描述当前消息的附件；被引用消息的附件放在 ctx.state.quotedAttachments。
 */
import * as path from 'node:path';
import type { MiddlewareContext, ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import {
  convertSilkToWav,
  isVoiceAttachment,
} from '@tencent-connect/qqbot-nodejs/protocol';
import type { MessageAttachment } from '../types.js';
import { transcribeAudio, resolveSTTConfig } from '../utils/stt.js';
import { formatVoiceText, formatDuration, type VoiceTranscript, type TranscriptSource } from '../utils/voice-text.js';
import { downloadRemoteMedia, type SavedMedia } from '../adapter/media.js';
import { getAdapters } from '../adapter/resolve.js';

export { formatVoiceText, formatDuration };
export type { VoiceTranscript, TranscriptSource };

/** 处理后的附件结果（写入 ctx.state.processedAttachments） */
export interface ProcessedAttachments {
  voiceText: string;
  imageUrls: string[];
  otherInfo: string;
  transcripts: VoiceTranscript[];
  /** 下载到本地的媒体路径（图片 + 语音，供 AI 引用） */
  localMediaPaths: string[];
  /** 对应 localMediaPaths 的 MIME type */
  localMediaTypes: string[];
  /** 远端 URL 列表（下载失败时的回退） */
  remoteMediaUrls: string[];
}

interface AttachmentMiddlewareOptions {
  /** 获取 runtime */
  getRuntime: () => any;
}

/**
 * 附件处理中间件
 *
 * SDK ctx 已提供 log 和 accountId，只需传入配置获取函数。
 */
export function attachmentProcessor(opts: AttachmentMiddlewareOptions) {
  return async (ctx: MiddlewareContext, next: () => Promise<void>) => {
    const msg = ctx.message;
    const attachments = msg.attachments as MessageAttachment[] | undefined;
    const quote = ctx.state.quote as ResolvedQuote | undefined;
    // 与当前消息附件 URL 相同的被引用附件不重复处理
    const currentUrls = new Set((attachments ?? []).map((a) => normalizeUrl(a.url)));
    const quoted = resolveQuotedAttachments(quote, currentUrls);

    if (attachments?.length || quoted.length > 0) {
      const runtime = opts.getRuntime();
      const adapters = getAdapters(runtime);
      const cfg = (adapters.getConfig?.() ?? {}) as Record<string, unknown>;
      const log = ctx.log;
      const [current, quotedResult] = await Promise.all([
        attachments?.length
          ? processAttachments(attachments, cfg, log)
          : Promise.resolve(undefined),
        quoted.length > 0
          ? processAttachments(quoted, cfg, log)
          : Promise.resolve(undefined),
      ]);

      // 当前消息附件与被引用消息附件分别存放，互不混入
      if (current && hasContent(current)) {
        ctx.state.processedAttachments = current;
      }
      if (quotedResult && hasContent(quotedResult)) {
        ctx.state.quotedAttachments = quotedResult;
      }
    }

    await next();
  };
}

// ── 被引用消息的附件 ──

/**
 * 取出被引用消息的附件（QQ 随引用事件推送的 msg_elements）。
 * 图片、语音、文件/视频都保留，交给 processAttachments 按当前消息附件同样的方式处理；
 * 只取带 URL 的附件。
 */
export function resolveQuotedAttachments(
  quote: ResolvedQuote | undefined,
  excludeUrls: Set<string> = new Set<string>(),
): MessageAttachment[] {
  if (!quote) return [];

  const result: MessageAttachment[] = [];
  for (const att of quote.attachments ?? []) {
    const url = normalizeUrl(att.url);
    if (!url || excludeUrls.has(url)) continue;
    result.push({
      content_type: att.contentType || 'application/octet-stream',
      url,
      ...(att.filename ? { filename: att.filename } : {}),
      ...(att.asrText ? { asr_refer_text: att.asrText } : {}),
    });
    excludeUrls.add(url);
  }

  return result;
}

function hasContent(result: ProcessedAttachments): boolean {
  return !!result.voiceText || result.imageUrls.length > 0 || !!result.otherInfo || result.localMediaPaths.length > 0;
}

function normalizeUrl(url: string | undefined): string {
  if (!url) return '';
  return url.startsWith('//') ? `https:${url}` : url;
}

// ── 核心处理逻辑 ──

type Log = { info: (m: string) => void; error: (m: string) => void; debug?: (m: string) => void };

async function processAttachments(
  attachments: MessageAttachment[],
  cfg: Record<string, unknown>,
  log?: Log,
): Promise<ProcessedAttachments> {
  const sttCfg = resolveSTTConfig(cfg);
  const audioPolicy = resolveAudioPolicy(cfg);

  const imageUrls: string[] = [];
  const otherParts: string[] = [];
  const transcripts: VoiceTranscript[] = [];
  const localMediaPaths: string[] = [];
  const localMediaTypes: string[] = [];
  const remoteMediaUrls: string[] = [];

  // 并行下载所有附件
  const tasks = attachments.map(async (att) => {
    const isVoice = isVoiceAttachment(att);
    const isImage = att.content_type?.startsWith('image/');
    const url = normalizeUrl(att.url);

    if (isImage && url) {
      const localPath = await downloadMediaFile(url, att.filename, log);
      return { type: 'image' as const, localPath, url, contentType: att.content_type ?? 'image/png' };
    }

    if (isVoice) {
      const transcript = await processVoiceAttachment(att, sttCfg, audioPolicy, log);
      return { type: 'voice' as const, transcript };
    }

    // other 类型也尝试下载
    const saved = url ? await saveAttachment(url, att.filename, log) : null;
    return { type: 'other' as const, saved, contentType: att.content_type, filename: att.filename ?? att.content_type };
  });

  const results = await Promise.all(tasks);

  // 按原始顺序收集结果
  for (const result of results) {
    if (result.type === 'image') {
      if (result.localPath) {
        imageUrls.push(result.localPath);
        localMediaPaths.push(result.localPath);
        localMediaTypes.push(result.contentType);
      } else {
        imageUrls.push(result.url);
        remoteMediaUrls.push(result.url);
      }
    } else if (result.type === 'voice') {
      transcripts.push(result.transcript);
      if (result.transcript.localPath) {
        localMediaPaths.push(result.transcript.localPath);
        localMediaTypes.push('audio/wav');
      } else if (result.transcript.remoteUrl) {
        remoteMediaUrls.push(result.transcript.remoteUrl);
      }
    } else if (result.type === 'other') {
      if (result.saved) {
        otherParts.push(`[Attachment: ${result.saved.path}]`);
        localMediaPaths.push(result.saved.path);
        localMediaTypes.push(resolveFileType(result.contentType, result.saved.contentType));
      } else {
        otherParts.push(`[Attachment: ${result.filename}]`);
      }
    }
  }

  return {
    voiceText: formatVoiceText(transcripts),
    imageUrls,
    otherInfo: otherParts.join('\n'),
    transcripts,
    localMediaPaths,
    localMediaTypes,
    remoteMediaUrls,
  };
}

// ── 语音处理 ──

async function processVoiceAttachment(
  att: MessageAttachment,
  sttCfg: ReturnType<typeof resolveSTTConfig>,
  audioPolicy: AudioPolicyResolved,
  log?: Log,
): Promise<VoiceTranscript> {
  const asrReferText = att.asr_refer_text?.trim() || undefined;
  // 远端 URL 兜底：优先 wav_url，其次原始 url
  const remoteUrl = normalizeUrl(att.voice_wav_url) || normalizeUrl(att.url) || undefined;

  // STT 未配置：直接走 ASR / fallback
  if (!sttCfg) {
    if (asrReferText) {
      log?.debug?.(`Voice: using asr_refer_text (STT not configured)`);
      return { text: asrReferText, source: 'asr', asrReferText, remoteUrl };
    }
    return {
      text: '[Voice message - transcription unavailable]',
      source: 'fallback',
      asrReferText,
      remoteUrl,
    };
  }

  let localPath: string | undefined;
  let duration: number | undefined;

  try {
    const wavUrl = normalizeUrl(att.voice_wav_url);
    if (wavUrl) {
      const downloaded = await downloadMediaFile(wavUrl, undefined, log);
      if (downloaded) {
        localPath = downloaded;
        log?.debug?.(`Voice: downloaded WAV from voice_wav_url`);
      }
    }

    if (!localPath) {
      const silkUrl = normalizeUrl(att.url);
      if (silkUrl) {
        const silkPath = await downloadMediaFile(silkUrl, att.filename, log);
        if (silkPath) {
          const ext = path.extname(silkPath).toLowerCase();
          if (audioPolicy.sttDirectFormats.includes(ext)) {
            localPath = silkPath;
          } else {
            const wavResult = await convertSilkToWav(silkPath);
            if (wavResult) {
              localPath = wavResult.wavPath;
              duration = wavResult.duration / 1000;
              log?.debug?.(`Voice: SILK→WAV (${formatDuration(duration)})`);
            } else {
              localPath = silkPath;
            }
          }
        }
      }
    }
  } catch (err) {
    log?.error(`Voice download/convert failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (localPath) {
    try {
      const transcript = await transcribeAudio(localPath, cfg2stt(sttCfg));
      if (transcript) {
        log?.debug?.(`Voice STT: ${transcript.slice(0, 80)}...`);
        return { text: transcript, source: 'stt', duration, localPath, remoteUrl, asrReferText };
      }
    } catch (err) {
      log?.error(`Voice STT failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (asrReferText) {
    return { text: asrReferText, source: 'asr', duration, localPath, remoteUrl, asrReferText };
  }

  return {
    text: '[Voice message - transcription failed]',
    source: 'fallback',
    duration,
    localPath,
    remoteUrl,
    asrReferText,
  };
}

// ── 配置 ──

interface AudioPolicyResolved {
  sttDirectFormats: string[];
  uploadDirectFormats: string[];
  transcodeEnabled: boolean;
}

function resolveAudioPolicy(cfg: Record<string, unknown>): AudioPolicyResolved {
  const channels = cfg.channels as Record<string, unknown> | undefined;
  const qqbot = channels?.qqbot as Record<string, unknown> | undefined;
  const policy = qqbot?.audioFormatPolicy as Record<string, unknown> | undefined;

  return {
    sttDirectFormats: normalizeFormats((policy?.sttDirectFormats as string[]) ?? []),
    uploadDirectFormats: normalizeFormats(
      (policy?.uploadDirectFormats as string[]) ??
      (qqbot?.voiceDirectUploadFormats as string[]) ??
      ['.wav', '.mp3', '.silk'],
    ),
    transcodeEnabled: (policy?.transcodeEnabled as boolean) !== false,
  };
}

function normalizeFormats(formats: string[]): string[] {
  return formats.map((f) => {
    const lower = f.toLowerCase().trim();
    return lower.startsWith('.') ? lower : `.${lower}`;
  });
}

function cfg2stt(sttCfg: NonNullable<ReturnType<typeof resolveSTTConfig>>): Record<string, unknown> {
  return { channels: { qqbot: { stt: sttCfg } } };
}

// ── 文件工具 ──

function resolveFileType(declared?: string, saved?: string): string {
  const mime = (value?: string) => value?.split(';', 1)[0]?.trim().toLowerCase();
  const type = mime(declared);
  // QQ 未指明具体类型时才参考保存结果，其他文件仍使用二进制兜底。
  const effective = !type || type === 'application/octet-stream' ? mime(saved) : type;
  return effective === 'video/mp4' ? effective : 'application/octet-stream';
}

async function downloadMediaFile(
  url: string,
  filename?: string,
  log?: Log,
): Promise<string | null> {
  return (await saveAttachment(url, filename, log))?.path ?? null;
}

async function saveAttachment(
  url: string,
  filename?: string,
  log?: Log,
): Promise<SavedMedia | null> {
  // 仅允许 HTTPS（安全策略）
  if (!url.startsWith('https://')) {
    log?.debug?.(`Skipping non-HTTPS URL: ${url.slice(0, 80)}`);
    return null;
  }

  try {
    const result = await downloadRemoteMedia({
      url,
      subdir: 'qqbot/downloads',
      originalFilename: filename,
      maxBytes: 500 * 1024 * 1024,
      timeoutMs: 120_000,
    });
    log?.debug?.(`Downloaded: ${result.path}`);
    return result;
  } catch (err) {
    log?.error(`Download failed: ${url.slice(0, 80)} — ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
