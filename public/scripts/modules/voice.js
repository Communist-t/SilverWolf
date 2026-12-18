/**
 * modules/voice.js — 语音能力（感知层）
 *
 * 1. TTS 播放：调用后端 /tts 合成 MP3 并播放（引擎在设置面板选择，失败直接提示）
 * 2. 语音输入：Web Speech API（SpeechRecognition）转文字填入输入框
 *
 * 朗读开关持久化到 localStorage（silverwolf-voice-enabled）。
 */

import { apiFetch } from "../core/api-client.js";
import { showToast } from "../ui/dialogs.js";

const VOICE_ENABLED_KEY = "silverwolf-voice-enabled";
const VOICE_INPUT_KEY = "silverwolf-voice-input-enabled";

let currentAudio = null; // 正在播放的 Audio（打断上一个）
let speaking = false;    // 是否正在朗读（后端 MP3 或本地合成都算）
let activeToken = 0;     // 每次朗读一个令牌，用于丢弃上一段过期的结束事件
let activeOnEnd = null;  // 当前朗读结束后的回调（段落朗读按钮复位）

/** 是否正在朗读 */
export function isSpeaking() {
  return speaking;
}

/** 当前这段朗读正常结束 / 出错：复位按钮状态 */
function finishToken(token, onEnd) {
  if (token !== activeToken) return; // 已被新的朗读顶掉，忽略过期事件
  speaking = false;
  activeOnEnd = null;
  if (onEnd) {
    try { onEnd(); } catch {}
  }
}

/** 是否开启"自动朗读回复" */
export function isVoiceEnabled() {
  try {
    return localStorage.getItem(VOICE_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setVoiceEnabled(on) {
  try {
    localStorage.setItem(VOICE_ENABLED_KEY, on ? "1" : "0");
  } catch {}
}

/** 是否开启语音输入（麦克风按钮） */
export function isVoiceInputEnabled() {
  try {
    return localStorage.getItem(VOICE_INPUT_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setVoiceInputEnabled(on) {
  try {
    localStorage.setItem(VOICE_INPUT_KEY, on ? "1" : "0");
  } catch {}
}

/** 浏览器是否支持语音输入 */
export function speechRecognitionSupported() {
  return Boolean(
    window.SpeechRecognition || window.webkitSpeechRecognition
  );
}

/**
 * 合成并播放一段语音（银狼音色）。
 * - 优先使用预生成缓存（渲染完成时已批量合成），点一下立即出声
 * - 缓存未命中时再调用后端 /tts；失败不做静默降级，直接弹错误提示
 * - 自动打断上一段未播完的语音
 * @param {string} text
 * @param {{ force?: boolean, onEnd?: Function }} [opts]
 * @returns {Promise<boolean>} 是否成功开始播放
 */
export async function speak(text, { force = false, onEnd = null } = {}) {
  if (!text || !text.trim()) return false;
  if (!force && !isVoiceEnabled()) return false;

  const clean = cleanForTts(text);
  if (!clean) return false;

  // 打断上一段，避免叠音
  stopSpeaking();
  const token = ++activeToken;
  activeOnEnd = onEnd;

  // ① 命中预生成缓存：零延迟播放
  const cached = audioCache.get(clean);
  if (cached) {
    if (await playBlob(cached, token, onEnd)) return true;
  }

  // ② 缓存未命中：现合成
  try {
    const response = await apiFetch("/tts", {
      method: "POST",
      body: JSON.stringify({ text: clean }),
    });
    if (response.ok) {
      const blob = await response.blob();
      if (blob.size > 0) {
        rememberAudio(clean, blob);
        if (await playBlob(blob, token, onEnd)) return true;
      }
      showToast("朗读失败：后端返回了空音频");
      finishToken(token, onEnd);
      return false;
    }
    // 后端返回错误（502/400 等）：取具体原因弹提示
    const data = await response.json().catch(() => null);
    const detail = data?.error || `HTTP ${response.status}`;
    showToast(`朗读失败：${detail}`);
    finishToken(token, onEnd);
    return false;
  } catch {
    showToast("朗读失败：后端服务不可用");
    finishToken(token, onEnd);
    return false;
  }
}

/** 去除 Markdown 符号，避免朗读奇怪内容；同一个 key 供缓存复用 */
function cleanForTts(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, "（代码）")
    .replace(/[*_#`>~|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── 预生成缓存 ───────────────────────────────────────────
// 消息渲染完成后一次性批量合成所有段落，点按钮直接播，不用等网络。

const audioCache = new Map(); // cleanText -> Blob
const CACHE_LIMIT = 60;       // 最多缓存多少段，超出丢弃最早的
const inFlight = new Set();   // 正在批量合成的文本，避免重复提交（重复=重复计费）

function rememberAudio(key, blob) {
  if (audioCache.has(key)) audioCache.delete(key);
  audioCache.set(key, blob);
  while (audioCache.size > CACHE_LIMIT) {
    const oldest = audioCache.keys().next().value;
    audioCache.delete(oldest);
  }
}

/**
 * 批量预生成：把消息里所有可朗读段落一次性提交给后端。
 * @param {Array<{ id: string, text: string }>} segments
 */
export async function prefetchAudio(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return;

  const pending = [];
  const seen = new Set();
  for (const seg of segments) {
    const clean = cleanForTts(seg?.text ?? "");
    if (!clean || audioCache.has(clean) || seen.has(clean) || inFlight.has(clean)) continue;
    seen.add(clean);
    pending.push({ id: String(seg.id ?? pending.length), text: clean });
  }
  if (pending.length === 0) return;

  for (const p of pending) inFlight.add(p.text);

  try {
    const response = await apiFetch("/tts/batch", {
      method: "POST",
      body: JSON.stringify({ segments: pending }),
    });
    if (!response.ok) return; // 预生成失败静默，点击时再走现合成
    const data = await response.json();
    for (const item of data?.results ?? []) {
      if (!item?.audio) continue;
      const src = pending.find((p) => p.id === item.id);
      if (!src) continue;
      const bytes = Uint8Array.from(atob(item.audio), (ch) => ch.charCodeAt(0));
      rememberAudio(src.text, new Blob([bytes], { type: "audio/mpeg" }));
    }
  } catch {
    // 预生成是锦上添花，失败不影响点击朗读
  } finally {
    for (const p of pending) inFlight.delete(p.text);
  }
}

/** 播放一个音频 Blob；成功返回 true */
async function playBlob(blob, token, onEnd) {
  try {
    const url = URL.createObjectURL(blob);

    if (currentAudio) {
      try { currentAudio.pause(); } catch {}
      try { URL.revokeObjectURL(currentAudio._src); } catch {}
      currentAudio = null;
    }

    const audio = new Audio(url);
    audio._src = url;
    currentAudio = audio;
    audio.onended = () => {
      try { URL.revokeObjectURL(url); } catch {}
      if (currentAudio === audio) currentAudio = null;
      finishToken(token, onEnd);
    };
    audio.onerror = () => {
      try { URL.revokeObjectURL(url); } catch {}
      if (currentAudio === audio) currentAudio = null;
      finishToken(token, onEnd);
    };
    await audio.play();
    if (token === activeToken) speaking = true;
    return true;
  } catch {
    return false;
  }
}

/** 停止当前播放（并复位按钮） */
export function stopSpeaking() {
  activeToken += 1; // 让上一段过期的 ended/error 事件失效
  const pendingOnEnd = activeOnEnd;
  activeOnEnd = null;
  if (currentAudio) {
    try { currentAudio.pause(); } catch {}
    try { URL.revokeObjectURL(currentAudio._src); } catch {}
    currentAudio = null;
  }
  try { window.speechSynthesis?.cancel(); } catch {}
  speaking = false;
  if (pendingOnEnd) {
    try { pendingOnEnd(); } catch {}
  }
}

// ─── 语音输入 ─────────────────────────────────────────────

let recognizer = null;
let recognizing = false;

function getRecognizer() {
  if (recognizer) return recognizer;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const r = new SR();
  r.lang = "zh-CN";
  r.continuous = false;
  r.interimResults = false;
  r.maxAlternatives = 1;
  recognizer = r;
  return r;
}

/**
 * 开始一次语音输入（结果填入输入框）。
 * @returns {Promise<string|null>} 识别到的文本，取消/失败返回 null
 */
export function startVoiceInput() {
  return new Promise((resolve) => {
    const r = getRecognizer();
    if (!r) {
      showToast("当前浏览器不支持语音输入，请使用 Chrome/Edge");
      resolve(null);
      return;
    }
    if (recognizing) {
      try { r.abort(); } catch {}
      recognizing = false;
      resolve(null);
      return;
    }

    recognizing = true;
    let settled = false;

    const finish = (text) => {
      if (settled) return;
      settled = true;
      recognizing = false;
      resolve(text);
    };

    r.onresult = (event) => {
      const text = event.results?.[0]?.[0]?.transcript?.trim() || "";
      finish(text || null);
    };
    r.onerror = () => finish(null);
    r.onend = () => finish(null);

    try {
      r.start();
    } catch {
      recognizing = false;
      finish(null);
    }
  });
}

/** 语音输入是否进行中 */
export function isRecognizing() {
  return recognizing;
}
