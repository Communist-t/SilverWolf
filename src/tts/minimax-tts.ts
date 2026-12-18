/**
 * MiniMax 音色克隆 TTS —— 用银狼参考音频克隆出的专属音色合成
 *
 * 调用方式：POST {baseURL}/v1/t2a_v2
 *  - 鉴权：Authorization: Bearer <MINIMAX_API_KEY>
 *  - 返回 JSON，音频是 hex 字符串（data.audio），需要解码成 MP3
 *
 * 注意：音色（voice_id）需先用 /v1/files/upload + /v1/voice_clone 克隆好，
 * 本项目已在 MiniMax 侧创建 silverwolf01 / silverwolf02 两个银狼音色。
 */

import { config } from "../config.js";

const MAX_TEXT_LENGTH = 2000;

export class MinimaxTtsError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "MinimaxTtsError";
  }
}

/** 是否配置了云端克隆音色 */
export function isCloneVoiceConfigured(): boolean {
  const { apiKey, voiceId } = config.tts.minimax;
  return Boolean(apiKey && voiceId);
}

/** 合成一段语音，返回 MP3 buffer（失败抛 MinimaxTtsError） */
export async function synthesizeMinimax(
  text: string,
  voiceId: string = config.tts.minimax.voiceId
): Promise<Buffer> {
  const { apiKey, model, baseURL, timeoutMs } = config.tts.minimax;
  if (!apiKey) throw new MinimaxTtsError("未配置 MINIMAX_API_KEY");
  if (!voiceId) throw new MinimaxTtsError("未配置 MINIMAX_VOICE_ID");

  const payload = {
    model,
    text: text.slice(0, MAX_TEXT_LENGTH),
    stream: false,
    voice_setting: { voice_id: voiceId, speed: 1, vol: 1, pitch: 0 },
    audio_setting: { sample_rate: 32000, bitrate: 128000, format: "mp3", channel: 1 },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${baseURL}/v1/t2a_v2`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    throw new MinimaxTtsError(
      controller.signal.aborted ? "MiniMax 合成超时" : `MiniMax 请求失败：${(error as Error).message}`
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new MinimaxTtsError(`MiniMax 接口返回 HTTP ${response.status}`, response.status);
  }

  const json = (await response.json().catch(() => null)) as
    | { data?: { audio?: string }; base_resp?: { status_code?: number; status_msg?: string } }
    | null;
  if (!json) throw new MinimaxTtsError("MiniMax 返回内容不是合法 JSON");

  const code = json.base_resp?.status_code ?? -1;
  if (code !== 0) {
    throw new MinimaxTtsError(`MiniMax 合成失败：${json.base_resp?.status_msg || `code ${code}`}`, code);
  }

  const hex = json.data?.audio;
  if (!hex || hex.length < 2) throw new MinimaxTtsError("MiniMax 未返回音频数据");

  const buffer = Buffer.from(hex, "hex");
  if (buffer.length === 0) throw new MinimaxTtsError("MiniMax 音频解码失败");
  return buffer;
}
