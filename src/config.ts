import "dotenv/config";
import { boundedInteger } from "./utils/numbers.js";
import { collectConfigErrors } from "./utils/config-validation.js";

export const config = {
  llm: {
    // 模型配置（provider/base_url/model/api_key）统一存于数据库 llm_model_configs，
    // 不再从 .env 读取。proxyURL 为可选代理，仍由环境变量控制。
    proxyURL: process.env.LLM_PROXY_URL ?? "",
  },
  server: {
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: boundedInteger(process.env.PORT, 3000, 1, 65535),
    requestTimeoutMs: boundedInteger(process.env.REQUEST_TIMEOUT_MS, 90000, 5000, 300000),
  },
  search: {
    timeoutMs: boundedInteger(process.env.WEB_SEARCH_TIMEOUT_MS, 20000, 1000, 60000),
    retries: boundedInteger(process.env.WEB_SEARCH_RETRIES, 2, 0, 5),
    cacheTtlMs: boundedInteger(process.env.WEB_SEARCH_CACHE_TTL_MS, 300000, 0, 3600000),
  },
  logging: {
    level: process.env.LOG_LEVEL ?? "info",
  },
  security: {
    authToken: process.env.APP_AUTH_TOKEN?.trim() ?? "",
  },
  smtp: {
    host: process.env.SMTP_HOST ?? "",
    port: boundedInteger(process.env.SMTP_PORT, 587, 1, 65535),
    user: process.env.SMTP_USER ?? "",
    pass: process.env.SMTP_PASS ?? "",
    from: process.env.SMTP_FROM ?? "",
  },
  proactive: {
    // 主动关怀总开关（false 时调度器不生成任何主动消息）
    enabled: (process.env.PROACTIVE_ENABLED ?? "true").toLowerCase() !== "false",
    // 静默时段（用户本地时区，24h）：此时段不主动发消息，避免深夜打扰
    quietStart: process.env.PROACTIVE_QUIET_START ?? "23:00",
    quietEnd: process.env.PROACTIVE_QUIET_END ?? "08:00",
    // 同一用户每日主动消息上限
    maxPerDay: boundedInteger(process.env.PROACTIVE_MAX_PER_DAY, 3, 0, 20),
    // 距上次活跃多久才考虑主动开口（分钟）
    minIdleMinutes: boundedInteger(process.env.PROACTIVE_MIN_IDLE_MINUTES, 180, 10, 1440),
    // 两条主动消息之间的最小间隔（分钟）：防止一次扫描后连续几轮把当日额度烧光
    minIntervalMinutes: boundedInteger(process.env.PROACTIVE_MIN_INTERVAL_MINUTES, 120, 10, 1440),
    // 主动消息生成时附带语音
    voiceEnabled: (process.env.PROACTIVE_VOICE_ENABLED ?? "false").toLowerCase() === "true",
    // 静默时段与「当日」计数的判定时区（IANA 名，如 Asia/Shanghai）；空值回退系统时区
    timezone: process.env.PROACTIVE_TIMEZONE?.trim() ?? "",
  },
  presence: {
    // 同一用户活跃时间的写库防抖窗口（秒）：0 表示每次消息都写库
    touchDebounceSec: boundedInteger(process.env.PRESENCE_TOUCH_DEBOUNCE_SEC, 60, 0, 600),
  },
  channels: {
    // 单个通道适配器投递消息的超时（毫秒）：超时判定失败，避免卡死补发循环
    deliverTimeoutMs: boundedInteger(process.env.CHANNEL_DELIVER_TIMEOUT_MS, 8000, 1000, 60000),
  },
  tts: {
    // 云端音色克隆。key/voiceId 任一为空时该 provider 不启用；
    // 优先级：cosyvoice > minimax > msedge-tts 免费兜底
    cosyvoice: {
      apiKey: process.env.COSYVOICE_API_KEY?.trim() ?? "",
      voiceId: process.env.COSYVOICE_VOICE_ID?.trim() ?? "",
      model: process.env.COSYVOICE_MODEL?.trim() || "cosyvoice-v3.5-flash",
      baseURL: (process.env.COSYVOICE_BASE_URL?.trim() || "https://dashscope.aliyuncs.com").replace(/\/$/, ""),
      // 长文本 + SSML 合成明显更慢（1000 字约需 40–70s），默认给 90s
      timeoutMs: boundedInteger(process.env.COSYVOICE_TTS_TIMEOUT_MS, 90000, 3000, 300000),
    },
    minimax: {
      apiKey: process.env.MINIMAX_API_KEY?.trim() ?? "",
      voiceId: process.env.MINIMAX_VOICE_ID?.trim() ?? "",
      model: process.env.MINIMAX_TTS_MODEL?.trim() || "speech-02-hd",
      baseURL: (process.env.MINIMAX_BASE_URL?.trim() || "https://api.minimax.chat").replace(/\/$/, ""),
      timeoutMs: boundedInteger(process.env.MINIMAX_TTS_TIMEOUT_MS, 20000, 3000, 120000),
    },
  },
} as const;

/** 启动时校验必须的环境变量 */
export function validateConfig(): void {
  const errors = collectConfigErrors(process.env);
  if (errors.length > 0) {
    throw new Error(`${errors.join("；")}。请检查 .env 文件。`);
  }
}
