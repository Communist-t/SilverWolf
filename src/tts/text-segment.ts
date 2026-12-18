/**
 * 文本分段 + MP3 拼接工具
 *
 * 长文本不能一口气喂给 TTS（韵律会塌），也不能按单句喂（每句二三十字、
 * 没有上下文，拼起来又急又碎）。折中做法：
 *   1. 按句末标点切成句子；
 *   2. 把若干句子聚成 200 字左右的"语义块"，块内上下文完整；
 *   3. 块之间插入真实静音（420ms / 220ms），模拟换气停顿；
 *   4. 帧级拼接成一段完整 MP3。
 */

/** 单句目标长度：超过就继续按逗号切 */
const MAX_SENTENCE_CHARS = 90;
/** 太短的句子并到前一句，避免"嗯。""好。"这种碎片单独合成 */
const MIN_SENTENCE_CHARS = 6;
/** 语义块目标长度 */
const MAX_BLOCK_CHARS = 200;

/** 按句末标点切分，保留标点 */
export function splitIntoSentences(text: string): string[] {
  const normalized = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  const rawParts = normalized
    .split(/(?<=[。！？；!?;…\n])/u)
    .map((s) => s.trim())
    .filter(Boolean);

  // 过短的句子并入上一句
  const merged: string[] = [];
  for (const part of rawParts) {
    const prev = merged[merged.length - 1];
    if (prev && prev.length < MIN_SENTENCE_CHARS) {
      merged[merged.length - 1] = prev + part;
    } else {
      merged.push(part);
    }
  }

  // 仍然过长的句子按逗号再切
  const result: string[] = [];
  for (const sentence of merged) {
    if (sentence.length <= MAX_SENTENCE_CHARS) {
      result.push(sentence);
      continue;
    }
    const clauses = sentence.split(/(?<=[，、,])/u).map((s) => s.trim()).filter(Boolean);
    let buffer = "";
    for (const clause of clauses) {
      if ((buffer + clause).length > MAX_SENTENCE_CHARS && buffer) {
        result.push(buffer);
        buffer = clause;
      } else {
        buffer += clause;
      }
    }
    if (buffer) result.push(buffer);
  }

  return result.filter((s) => s.trim().length > 0);
}

/** 把句子聚成语义块。maxBreaks 用于限制块内句末停顿数量（后端对 break 数敏感） */
export function splitIntoBlocks(text: string, maxChars = MAX_BLOCK_CHARS, maxBreaks = 36): string[] {
  const sentences = splitIntoSentences(text);
  if (sentences.length <= 1) return sentences;

  const blocks: string[] = [];
  let buffer = "";
  let breaks = 0;
  for (const sentence of sentences) {
    const sentenceBreaks = countSsmlBreaks(sentence);
    const overflow =
      buffer &&
      (buffer.length + sentence.length > maxChars || breaks + sentenceBreaks > maxBreaks);
    if (overflow) {
      blocks.push(buffer);
      buffer = sentence;
      breaks = sentenceBreaks;
    } else {
      buffer += sentence;
      breaks += sentenceBreaks;
    }
  }
  if (buffer) blocks.push(buffer);
  return blocks;
}

/** 块末标点决定停顿长度（毫秒） */
export function pauseAfter(text: string): number {
  const last = text.trim().slice(-1);
  if (/[。！？!?…]/.test(last)) return 420; // 句末：明显换气
  if (/[，、,；;：:]/.test(last)) return 220; // 分句：轻微停顿
  return 320;
}

// ─── SSML ────────────────────────────────────────────────
//
// 实测结论（2026-12）：加情绪 instruction 反而更假，不加指令最像本人；
// 真正能提升"人味"的是停顿节奏。SSML 只改时间轴、不动发声，
// 是唯一能精确控制停顿而不破坏音色的手段。标签不计费。

/** 句末停顿（毫秒）——N2 档，实测与 420ms 听感无显著差别 */
const SSML_END_MS = 280;
/** 疑问/感叹句的落点停顿，比陈述句稍长 */
const SSML_QUESTION_MS = 320;
/** 换行处的停顿（段落之间） */
const SSML_LINE_MS = 500;

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 把纯文本转成 SSML：**只在句末**插入停顿。
 *
 * 为什么不在逗号处插：实测一次请求里 break 标签超过约 40 个，
 * 阿里后端会稳定返回 500（Receive batching backend response failed）；
 * 而且逗号停顿由模型自己处理更自然，硬插反而机械。
 */
export function toSsml(text: string, { endMs = SSML_END_MS, questionMs = SSML_QUESTION_MS, lineMs = SSML_LINE_MS } = {}): string {
  let body = escapeXml(String(text ?? "").trim());

  // 换行 → 段落停顿
  body = body.replace(/\n+/g, `<break time="${lineMs}ms"/>`);

  // 句末标点：先处理问号感叹号（更长），再处理句号，避免重复插入
  body = body.replace(/([！？])/g, `$1<break time="${questionMs}ms"/>`);
  body = body.replace(/([。])(?!<break)/g, `$1<break time="${endMs}ms"/>`);

  return `<speak>${body}</speak>`;
}

/** 估算 SSML 里 break 标签数量，用于控制单次请求规模 */
export function countSsmlBreaks(text: string): number {
  const matches = String(text ?? "").match(/[。！？]/g);
  return matches ? matches.length : 0;
}

// ─── MP3 帧处理 ──────────────────────────────────────────

const BITRATE_MPEG1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const BITRATE_MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SAMPLE_RATE: Record<number, number[]> = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000],  // MPEG2.5
};

interface FrameInfo {
  header: Buffer;      // 4 字节帧头
  frameLen: number;    // 整帧字节数
  samplesPerFrame: number;
  sampleRate: number;
}

/** 从 MP3 buffer 里找第一个同步字，解析帧头参数 */
function readFrameInfo(buf: Buffer): FrameInfo | null {
  let off = 0;
  while (off < buf.length - 4 && !(buf[off] === 0xff && (buf[off + 1] & 0xe0) === 0xe0)) off++;
  if (off >= buf.length - 4) return null;

  const header = Buffer.from(buf.subarray(off, off + 4));
  const versionBits = (header[1] >> 3) & 0x03;
  const bitrateIdx = (header[2] >> 4) & 0x0f;
  const sampleRateIdx = (header[2] >> 2) & 0x03;
  const padding = (header[2] >> 1) & 0x01;

  const sampleRate = SAMPLE_RATE[versionBits]?.[sampleRateIdx];
  const bitrate = (versionBits === 3 ? BITRATE_MPEG1 : BITRATE_MPEG2)[bitrateIdx];
  if (!sampleRate || !bitrate) return null;

  const samplesPerFrame = versionBits === 3 ? 1152 : 576;
  const frameLen = Math.floor((samplesPerFrame / 8) * bitrate * 1000 / sampleRate) + padding;
  return { header, frameLen, samplesPerFrame, sampleRate };
}

/** 生成指定时长的静音帧（复用模板帧头，只把数据区清零） */
export function buildSilence(template: Buffer, ms: number): Buffer {
  const info = readFrameInfo(template);
  if (!info) return Buffer.alloc(0);

  const header = Buffer.from(info.header);
  header[2] &= ~0x02; // 清 padding 位，保证帧长与计算一致
  const frameLen = info.frameLen - (info.header[2] & 0x02 ? 1 : 0);

  const frames = Math.max(1, Math.round((ms / 1000) * (info.sampleRate / info.samplesPerFrame)));
  const frame = Buffer.alloc(frameLen);
  header.copy(frame, 0);

  const out = Buffer.alloc(frameLen * frames);
  for (let i = 0; i < frames; i++) frame.copy(out, i * frameLen);
  return out;
}

function stripId3(buf: Buffer): Buffer {
  if (buf.length > 10 && buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    const size =
      ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    const start = 10 + size;
    if (start < buf.length) return buf.subarray(start);
  }
  return buf;
}

/** 直接首尾相接（去 ID3 头） */
export function concatMp3(buffers: Buffer[]): Buffer {
  return Buffer.concat(buffers.map(stripId3));
}

/**
 * 按块拼接，块之间插入静音。pauses 与 blocks 等长，最后一块之后不插。
 */
export function concatWithPauses(blocks: Buffer[], pauses: number[]): Buffer {
  const parts: Buffer[] = [];
  blocks.forEach((block, i) => {
    const clean = stripId3(block);
    parts.push(clean);
    if (i < blocks.length - 1) {
      const silence = buildSilence(clean, pauses[i] ?? 320);
      if (silence.length > 0) parts.push(silence);
    }
  });
  return Buffer.concat(parts);
}
