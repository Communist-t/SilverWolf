/**
 * TTS 语音合成服务 —— 基于 msedge-tts（微软 Edge 朗读 API，免费）
 *
 * 说明：
 *  - 服务端合成，浏览器只负责播放，因此未来 App / 网页端共用同一接口
 *  - 中文音色默认 zh-CN-XiaoyiNeural（晓伊，元气少女，贴合银狼人设）
 *  - 带内存缓存（LRU 风格），避免重复合成同一段文本
 */

import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { HttpsProxyAgent } from "https-proxy-agent";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { isCosyVoiceConfigured, synthesizeCosyVoice } from "./cosyvoice-tts.js";
import { isCloneVoiceConfigured, synthesizeMinimax } from "./minimax-tts.js";
import { getTtsEnginePreference, listTtsEngines } from "./tts-settings.js";
import { splitIntoBlocks, pauseAfter, concatWithPauses, toSsml, countSsmlBreaks } from "./text-segment.js";

export type TtsVoice = "zh-CN-XiaoyiNeural" | "zh-CN-XiaoxiaoNeural" | "zh-CN-YunxiNeural";
export type TtsEngine = "cosyvoice-clone" | "minimax-clone" | "edge";

/** 整体文本上限：内部会按句切分逐句合成，因此不再受单次请求字符数限制 */
const MAX_TEXT_LENGTH = 6000;
const CACHE_MAX = 200;
/** voice -> 复用实例（避免每次请求都重新握手） */
const ttsInstances = new Map<string, MsEdgeTTS>();

const cache = new Map<string, { data: Buffer; hits: number }>();
const cacheOrder: string[] = [];

const DEFAULT_VOICE: TtsVoice = "zh-CN-XiaoyiNeural";

function cacheKey(voice: TtsVoice, text: string): string {
  return `${voice}|${text}`;
}

function evictIfNeeded(): void {
  while (cache.size >= CACHE_MAX) {
    // 淘汰命中次数最少的（简单 LRU 近似：淘汰最早插入的）
    const oldest = cacheOrder.shift();
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function getTtsInstance(voice: TtsVoice): Promise<MsEdgeTTS> {
  let tts = ttsInstances.get(voice);
  if (!tts) {
    // 与 LLM / 联网搜索一致：支持通过代理访问微软语音服务（服务器网络受限时必需）
    const agent = config.llm.proxyURL ? new HttpsProxyAgent(config.llm.proxyURL) : undefined;
    tts = new MsEdgeTTS(agent ? { agent: agent as unknown as import("node:http").Agent } : undefined);
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    ttsInstances.set(voice, tts);
  }
  return tts;
}

export function validateTtsInput(text: unknown): { error?: string; text?: string } {
  if (typeof text !== "string" || text.trim().length === 0) {
    return { error: "文本不能为空" };
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return { error: `文本过长，最长 ${MAX_TEXT_LENGTH} 字` };
  }
  return { text: text.trim() };
}

/** 最近一次克隆音色失败原因（供 /tts/stats 诊断） */
const lastCloneErrorByEngine = new Map<string, string>();

/** 最近一次实际使用的引擎（供 /tts/stats 展示） */
let lastEngineUsed: TtsEngine = "edge";

/** 写缓存（LRU 近似） */
function storeCache(key: string, data: Buffer): void {
  cache.set(key, { data, hits: 1 });
  cacheOrder.push(key);
  evictIfNeeded();
}

/**
 * 合成语音，返回 MP3 buffer。
 * 引擎由设置面板选择（app_settings），同级选项不互相降级：
 * 所选引擎失败 / 未配置时直接抛错，由 /tts 返回具体错误给前端弹提示。
 */
export async function synthesize(
  text: string,
  voice: TtsVoice = DEFAULT_VOICE,
  options: { emotion?: string; rate?: number; ssml?: boolean } = {}
): Promise<{ buffer: Buffer; contentType: string; engine: TtsEngine }> {
  const engine = await getTtsEnginePreference();

  if (engine === "cosyvoice") {
    if (!isCosyVoiceConfigured()) {
      throw new Error("阿里云 CosyVoice 未配置（缺少 COSYVOICE_API_KEY 或 COSYVOICE_VOICE_ID）");
    }
    const instruction = options.emotion?.trim() || undefined;
    const rate = typeof options.rate === "number" && options.rate > 0 ? options.rate : undefined;
    const ssml = Boolean(options.ssml);
    const key = `cosyvoice|${config.tts.cosyvoice.voiceId}|${instruction ?? ""}|${rate ?? ""}|${ssml ? "ssml" : "plain"}|${text}`;
    const hit = cache.get(key);
    if (hit) {
      hit.hits += 1;
      lastEngineUsed = "cosyvoice-clone";
      return { buffer: hit.data, contentType: "audio/mpeg", engine: "cosyvoice-clone" };
    }
    const buffer = await synthesizeCosyVoice(text, { instruction, rate, ssml });
    storeCache(key, buffer);
    lastCloneErrorByEngine.delete("cosyvoice");
    logger.debug("tts", "cosyvoice synthesized", {
      voiceId: config.tts.cosyvoice.voiceId,
      emotion: instruction ?? "default",
      textLength: text.length,
      bytes: buffer.length,
    });
    lastEngineUsed = "cosyvoice-clone";
    return { buffer, contentType: "audio/mpeg", engine: "cosyvoice-clone" };
  }

  if (engine === "minimax") {
    if (!isCloneVoiceConfigured()) {
      throw new Error("MiniMax 未配置（缺少 MINIMAX_API_KEY 或 MINIMAX_VOICE_ID）");
    }
    const cloneKey = `minimax|${config.tts.minimax.voiceId}|${text}`;
    const cloneHit = cache.get(cloneKey);
    if (cloneHit) {
      cloneHit.hits += 1;
      lastEngineUsed = "minimax-clone";
      return { buffer: cloneHit.data, contentType: "audio/mpeg", engine: "minimax-clone" };
    }
    const buffer = await synthesizeMinimax(text);
    storeCache(cloneKey, buffer);
    lastCloneErrorByEngine.delete("minimax");
    logger.debug("tts", "minimax synthesized", {
      voiceId: config.tts.minimax.voiceId,
      textLength: text.length,
      bytes: buffer.length,
    });
    lastEngineUsed = "minimax-clone";
    return { buffer, contentType: "audio/mpeg", engine: "minimax-clone" };
  }

  // edge：微软 Edge TTS 免费音色
  const key = cacheKey(voice, text);
  const hit = cache.get(key);
  if (hit) {
    hit.hits += 1;
    lastEngineUsed = "edge";
      return { buffer: hit.data, contentType: "audio/mpeg", engine: "edge" };
  }

  const tts = await getTtsInstance(voice);
  const { audioStream } = await tts.toStream(text);

  const chunks: Buffer[] = [];
  for await (const chunk of audioStream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const buffer = Buffer.concat(chunks);
  if (buffer.length === 0) {
    throw new Error("TTS 合成结果为空");
  }

  storeCache(key, buffer);

  logger.debug("tts", "synthesized", { voice, textLength: text.length, bytes: buffer.length });
  lastEngineUsed = "edge";
  return { buffer, contentType: "audio/mpeg", engine: "edge" };
}

/**
 * 长文本合成。
 *
 * 策略（2026-12 实测确定）：
 *  - 1200 字以内：整段一次合成，文本转 SSML 只在句末插停顿。
 *    不切块 = 没有拼接点，声纹连贯，最接近"同一个人连续说话"。
 *  - 超过 1200 字：按 1000 字切块，块内同样走 SSML，块间补静音。
 *  - SSML 失败（后端偶发 500）时，同一引擎内回退纯文本重试一次。
 *
 * 注意：情绪 instruction 默认不传。实测加了指令模型会"演"，反而更假。
 */
const SSML_SINGLE_MAX = 1800;
/** 单次请求的句末停顿上限：实测超过约 40 个 break，后端会 500 */
const SSML_MAX_BREAKS = 36;
const BLOCK_MAX = 1000;

export async function synthesizeLong(
  text: string,
  voice: TtsVoice = DEFAULT_VOICE,
  options: { emotion?: string; rate?: number } = {}
): Promise<{ buffer: Buffer; contentType: string; engine: TtsEngine; sentences: number }> {
  const plain = String(text ?? "").trim();
  if (!plain) throw new Error("文本为空");

  const enginePref = await getTtsEnginePreference();
  const useSsml = enginePref === "cosyvoice";

  /** 单块合成：优先 SSML，失败退回纯文本（不换引擎） */
  const synthChunk = async (chunk: string) => {
    if (!useSsml) return synthesize(chunk, voice, options);
    try {
      return await synthesize(toSsml(chunk), voice, { ...options, ssml: true });
    } catch (err) {
      logger.warn("tts", "ssml synthesis failed, retry as plain text", {
        error: err instanceof Error ? err.message : String(err),
        length: chunk.length,
      });
      return synthesize(chunk, voice, options);
    }
  };

  if (plain.length <= SSML_SINGLE_MAX && countSsmlBreaks(plain) <= SSML_MAX_BREAKS) {
    const single = await synthChunk(plain);
    return { ...single, sentences: 1 };
  }

  const blocks = splitIntoBlocks(plain, BLOCK_MAX, SSML_MAX_BREAKS);
  const buffers: Buffer[] = new Array(blocks.length);
  let engine: TtsEngine = lastEngineUsed;
  const CONCURRENCY = 3;
  for (let i = 0; i < blocks.length; i += CONCURRENCY) {
    const slice = blocks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(slice.map((b) => synthChunk(b)));
    results.forEach((r, idx) => {
      buffers[i + idx] = r.buffer;
      engine = r.engine;
    });
  }

  const pauses = blocks.map((b) => pauseAfter(b));
  return {
    buffer: concatWithPauses(buffers, pauses),
    contentType: "audio/mpeg",
    engine,
    sentences: blocks.length,
  };
}

/** 当前 TTS 状态（供 /tts/stats） */
export function getTtsStats(): {
  cacheSize: number;
  voices: string[];
  engine: TtsEngine;
  cloneVoiceId: string | null;
  cloneLastError: string | null;
  engines: ReturnType<typeof listTtsEngines>;
} {
  const engineId = lastEngineUsed;
  return {
    cacheSize: cache.size,
    voices: [...ttsInstances.keys()],
    engine: engineId,
    cloneVoiceId:
      engineId === "cosyvoice-clone"
        ? config.tts.cosyvoice.voiceId
        : engineId === "minimax-clone"
          ? config.tts.minimax.voiceId
          : null,
    cloneLastError: [...lastCloneErrorByEngine.values()][0] ?? null,
    engines: listTtsEngines(),
  };
}
