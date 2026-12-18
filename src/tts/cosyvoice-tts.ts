/**
 * 阿里云百炼 CosyVoice TTS —— 银狼克隆音色（cosyvoice-v3.5-flash）
 *
 * 音色复刻已完成（免费），voice_id 存于环境变量 COSYVOICE_VOICE_ID。
 * 合成走官方 HTTP 接口（华北2-北京），非流式：返回 JSON 内含音频下载 URL，
 * 需要二次 GET 把音频拉回来。
 *
 * 情绪控制：input.instruction 传自然语言（如"用开心、得意的语气说"），
 * 克隆音色同样生效（已实测）。
 */

import { config } from "../config.js";

const MAX_TEXT_LENGTH = 2000;

export class CosyVoiceError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "CosyVoiceError";
  }
}

/** 是否配置了 CosyVoice 克隆音色 */
export function isCosyVoiceConfigured(): boolean {
  const { apiKey, voiceId } = config.tts.cosyvoice;
  return Boolean(apiKey && voiceId);
}

export interface CosyVoiceOptions {
  /** 自然语言情绪指令，如"用开心、得意的语气说"；留空则用默认语气 */
  instruction?: string;
  /** 语速，0.5–2.0，1.0 为原速 */
  rate?: number;
  /** 文本已按 SSML 处理后传入（含 <break> 停顿），需同时开 enable_ssml */
  ssml?: boolean;
}

/** 合成语音：返回 MP3 buffer（失败抛 CosyVoiceError） */
export async function synthesizeCosyVoice(
  text: string,
  options: CosyVoiceOptions = {}
): Promise<Buffer> {
  const { apiKey, voiceId, model, baseURL, timeoutMs } = config.tts.cosyvoice;
  if (!apiKey) throw new CosyVoiceError("未配置 COSYVOICE_API_KEY");
  if (!voiceId) throw new CosyVoiceError("未配置 COSYVOICE_VOICE_ID");

  const input: Record<string, unknown> = {
    text: text.slice(0, MAX_TEXT_LENGTH),
    voice: voiceId,
    format: "mp3",
    sample_rate: 32000,
  };
  if (options.instruction?.trim()) {
    input.instruction = options.instruction.trim();
  }
  if (typeof options.rate === "number" && options.rate > 0) {
    input.rate = Math.min(2, Math.max(0.5, options.rate));
  }
  if (options.ssml) {
    input.enable_ssml = true;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${baseURL}/api/v1/services/audio/tts/SpeechSynthesizer`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, input }),
      signal: controller.signal,
    });
  } catch (error) {
    throw new CosyVoiceError(
      controller.signal.aborted ? "CosyVoice 合成超时" : `CosyVoice 请求失败：${(error as Error).message}`
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new CosyVoiceError(
      `CosyVoice 接口返回 HTTP ${response.status}${body ? `：${body.slice(0, 200)}` : ""}`,
      response.status
    );
  }

  const json = (await response.json().catch(() => null)) as {
    output?: { audio?: { url?: string }; finish_reason?: string };
  } | null;
  const audioUrl = json?.output?.audio?.url;
  if (!audioUrl) throw new CosyVoiceError("CosyVoice 未返回音频 URL");

  // 拉取音频（URL 有效期有限，立即下载）
  const audioController = new AbortController();
  const audioTimer = setTimeout(() => audioController.abort(), timeoutMs);
  let audioResponse: Response;
  try {
    audioResponse = await fetch(audioUrl, { signal: audioController.signal });
    if (!audioResponse.ok) {
      throw new CosyVoiceError(`CosyVoice 音频下载失败：HTTP ${audioResponse.status}`);
    }
    const buffer = Buffer.from(await audioResponse.arrayBuffer());
    if (buffer.length === 0) throw new CosyVoiceError("CosyVoice 音频下载为空");
    return buffer;
  } catch (error) {
    if (error instanceof CosyVoiceError) throw error;
    throw new CosyVoiceError(
      audioController.signal.aborted ? "CosyVoice 音频下载超时" : `CosyVoice 音频下载失败：${(error as Error).message}`
    );
  } finally {
    clearTimeout(audioTimer);
  }
}
