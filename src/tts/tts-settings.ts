/**
 * TTS 引擎偏好 —— 持久化到 app_settings 表，设置面板可切换
 *
 * 引擎之间是同级选项，不做自动降级：
 *   - cosyvoice：阿里云百炼 CosyVoice 银狼克隆音色
 *   - minimax ：MiniMax 银狼克隆音色
 *   - edge    ：微软 Edge TTS 免费音色（离线兜底，需手动选）
 */

import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { isCosyVoiceConfigured } from "./cosyvoice-tts.js";
import { isCloneVoiceConfigured } from "./minimax-tts.js";

export type TtsEngineId = "cosyvoice" | "minimax" | "edge";

const SETTING_KEY = "tts_engine";
const VALID_ENGINES: TtsEngineId[] = ["cosyvoice", "minimax", "edge"];

export function isTtsEngineId(value: unknown): value is TtsEngineId {
  return typeof value === "string" && (VALID_ENGINES as string[]).includes(value);
}

/** 引擎是否已配置（key/voiceId 齐全），edge 永远可用 */
export function isEngineConfigured(engine: TtsEngineId): boolean {
  if (engine === "edge") return true;
  if (engine === "cosyvoice") return isCosyVoiceConfigured();
  return isCloneVoiceConfigured();
}

/** 未配置时的默认引擎：cosyvoice > minimax > edge */
function defaultEngine(): TtsEngineId {
  if (isCosyVoiceConfigured()) return "cosyvoice";
  if (isCloneVoiceConfigured()) return "minimax";
  return "edge";
}

export async function getTtsEnginePreference(): Promise<TtsEngineId> {
  try {
    const result = await pool.query(
      "SELECT value FROM app_settings WHERE key = $1",
      [SETTING_KEY]
    );
    const value = result.rows[0]?.value;
    if (isTtsEngineId(value)) return value;
  } catch {
    // 表不存在或查询失败时走默认值
  }
  return defaultEngine();
}

export async function setTtsEnginePreference(engine: TtsEngineId): Promise<void> {
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [SETTING_KEY, engine, new Date().toISOString()]
  );
}

export function listTtsEngines(): Array<{ id: TtsEngineId; label: string; desc: string; configured: boolean }> {
  return [
    {
      id: "cosyvoice",
      label: "阿里云 CosyVoice（银狼音色）",
      desc: "cosyvoice-v3.5-flash，按字符计费",
      configured: isCosyVoiceConfigured(),
    },
    {
      id: "minimax",
      label: "MiniMax（银狼音色）",
      desc: `speech-02-hd，按字符计费`,
      configured: isCloneVoiceConfigured(),
    },
    {
      id: "edge",
      label: "微软 Edge TTS（免费）",
      desc: "晓伊等系统音色，无需 Key",
      configured: true,
    },
  ];
}
