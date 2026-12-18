/**
 * TTS API —— /tts
 *
 * POST /tts        { text, voice?, emotion? }  -> MP3 音频（长文本自动切句合成）
 * POST /tts/batch  { segments: [{ id, text }] } -> 每段 MP3（base64），供前端预生成
 * GET  /tts/voices 可用音色列表
 * GET  /tts/stats  引擎/缓存状态
 *
 * 该接口被前端"朗读回复"与未来 App 共用，是感知层语音能力的统一出口。
 */

import { Hono } from "hono";
import { logger } from "../logger.js";
import { synthesizeLong, validateTtsInput, getTtsStats, type TtsVoice } from "../tts/tts-service.js";

export const ttsRoute = new Hono();

/** 单次请求总长上限：切句后逐句合成，因此可以比旧版的 800 字宽松得多 */
const MAX_TOTAL_CHARS = 6000;
/** 批量预生成：单次最多段数，防止一次提交过多把额度打光 */
const MAX_BATCH_SEGMENTS = 40;

const VOICES: Array<{ id: TtsVoice; label: string; desc: string }> = [
  { id: "zh-CN-XiaoyiNeural", label: "晓伊（元气少女）", desc: "默认，贴合银狼人设" },
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓（温柔女声）", desc: "标准中文女声" },
  { id: "zh-CN-YunxiNeural", label: "云希（少年音）", desc: "中性偏少年" },
];

/** 预置情绪词 → 自然语言指令 */
const EMOTION_PRESETS: Record<string, string> = {
  happy: "用开心、得意、带一点轻笑的语气说",
  surprise: "用惊讶、突然来精神的语气说",
  sad: "用低落、无奈的语气说",
  angry: "用生气、不耐烦的语气说",
  lazy: "用慵懒、随意的语气说",
};

function resolveEmotion(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const e = raw.trim();
  return EMOTION_PRESETS[e] ?? (e.length <= 30 ? e : undefined);
}

function resolveVoice(raw: unknown): TtsVoice {
  return typeof raw === "string" &&
    (raw as TtsVoice) in {
      "zh-CN-XiaoyiNeural": 1,
      "zh-CN-XiaoxiaoNeural": 1,
      "zh-CN-YunxiNeural": 1,
    }
    ? (raw as TtsVoice)
    : "zh-CN-XiaoyiNeural";
}

ttsRoute.get("/voices", (c) => c.json({ voices: VOICES }));

ttsRoute.post("/", async (c) => {
  const body = await c.req
    .json<{ text?: unknown; voice?: unknown; emotion?: unknown; rate?: unknown }>()
    .catch(() => null);
  if (!body) return c.json({ error: "请求体必须是有效 JSON" }, 400);

  const { error, text } = validateTtsInput(body.text);
  if (error) return c.json({ error }, 400);
  if ((text as string).length > MAX_TOTAL_CHARS) {
    return c.json({ error: `文本过长，最长 ${MAX_TOTAL_CHARS} 字` }, 400);
  }

  const voice = resolveVoice(body.voice);
  const emotion = resolveEmotion(body.emotion);
  const rate =
    typeof body.rate === "number" && body.rate > 0 ? Math.min(2, Math.max(0.5, body.rate)) : undefined;

  try {
    const { buffer, contentType, engine, sentences } = await synthesizeLong(text as string, voice, {
      emotion,
      rate,
    });
    const ab = new ArrayBuffer(buffer.byteLength);
    new Uint8Array(ab).set(buffer);
    return new Response(ab, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Silver-Wolf-Tts-Bytes": String(buffer.length),
        "X-Silver-Wolf-Tts-Engine": engine,
        "X-Silver-Wolf-Tts-Sentences": String(sentences),
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("tts", "synthesis failed", { voice, error: message });
    // 不降级：把具体失败原因透传给前端弹提示
    return c.json({ error: `语音合成失败：${message}` }, 502);
  }
});

/**
 * 批量预生成：前端在消息渲染完成后一次性提交所有段落，
 * 拿回每段音频（base64），点按钮即可秒播，不用等合成。
 */
ttsRoute.post("/batch", async (c) => {
  const body = await c.req
    .json<{ segments?: unknown; voice?: unknown; emotion?: unknown }>()
    .catch(() => null);
  if (!body || !Array.isArray(body.segments)) {
    return c.json({ error: "segments 必须是数组" }, 400);
  }
  if (body.segments.length > MAX_BATCH_SEGMENTS) {
    return c.json({ error: `一次最多 ${MAX_BATCH_SEGMENTS} 段` }, 400);
  }

  const voice = resolveVoice(body.voice);
  const emotion = resolveEmotion(body.emotion);
  const segments = body.segments as Array<{ id?: unknown; text?: unknown }>;

  const results: Array<{ id: string; audio?: string; bytes?: number; error?: string }> = [];
  for (const seg of segments) {
    const id = typeof seg.id === "string" ? seg.id : "";
    const { error, text } = validateTtsInput(seg.text);
    if (!id) continue;
    if (error) {
      results.push({ id, error });
      continue;
    }
    if ((text as string).length > MAX_TOTAL_CHARS) {
      results.push({ id, error: `文本过长，最长 ${MAX_TOTAL_CHARS} 字` });
      continue;
    }
    try {
      const { buffer } = await synthesizeLong(text as string, voice, { emotion });
      results.push({ id, audio: buffer.toString("base64"), bytes: buffer.length });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("tts", "batch segment failed", { id, error: message });
      results.push({ id, error: message });
    }
  }

  return c.json({ results });
});

ttsRoute.get("/stats", (c) => c.json(getTtsStats()));
