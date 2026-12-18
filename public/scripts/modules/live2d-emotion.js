/**
 * modules/live2d-emotion.js — 银狼情绪状态机 + Live2D 表情联动（感知层）
 *
 * 两个职责：
 * 1. 情绪状态机：维护 8 类情绪的持续强度值（0~10），
 *    命中关键词时按来源加权累加，空闲时每 60s 衰减 20%，
 *    让银狼的情绪有"延续感"而不是一次性反应。
 * 2. 表情联动：当前主导情绪 → 映射 Live2D 表情，
 *    通过 window.Live2DApp（主页面）或 BroadcastChannel（跨页控制页）驱动。
 *
 * 情绪摘要（getEmotionSummary）随聊天请求透传后端，
 * 后端据此微调回复语气，让表情与说话语气一致。
 */

const CHANNEL = "silverwolf-live2d";
const STATE_KEY = "silverwolf-emotion-state";

// 情绪 → 表情名（model3.json Expressions 中的 Name）
// neutral 无对应表情：保持模型默认立绘，不设置任何特殊表情（避免角色平白变成 o.o）
const EMOTION_EXPRESSION = {
  happy: "＞＜",
  excited: "星星眼",
  angry: "生气",
  tsundere: "黑脸",
  shy: "脸红爱心",
  sad: "流泪",
  surprised: "0.0",
  sleepy: "晕",
};

// 关键词 → 情绪（8 类，先命中先得，excited 优先于 happy）
const PATTERNS = [
  { emotion: "excited", re: /(好耶|太好了|太棒了|超厉害|好厉害|厉害啊|成功|搞定|完工|通关|赢了|万岁|太强了)/ },
  { emotion: "happy", re: /(哈哈|嘿嘿|嘻嘻|开心|高兴|有趣|好玩|可爱|不错|喜欢|爱你|么么|www|hhh)/ },
  { emotion: "angry", re: /(生气|愤怒|气死|可恶|讨厌|混蛋|滚开|闭嘴|烦死|受不了|怒了|(╬|怒))/ },
  { emotion: "tsundere", re: /(哼|才不是|才没有|傲娇|笨蛋|傻瓜|白痴|啰嗦|烦人|少来|随便你|我才不)/ },
  { emotion: "shy", re: /(害羞|脸红|不好意思|有点心动|心跳|心动|喜欢(?:你|啦|呢)|我爱你)/ },
  { emotion: "sad", re: /(难过|伤心|想哭|哭了|流泪|好累|累了|难受|委屈|呜呜|呜)/ },
  { emotion: "surprised", re: /(惊讶|震惊|什么|哇|真的假的|不会吧|啊[？?])/ },
  { emotion: "sleepy", re: /(困了|睡觉|晚安|好困|眯|哈欠)/ },
];

// 触发来源 → 情绪强度增量（提醒/问候比聊天稍微强一点，因为更"主动"）
const SOURCE_WEIGHT = {
  chat: 2,
  reminder: 2.5,
  greeting: 1.5,
};

// 衰减参数：每 60s 衰减 20%；强度低于阈值时归零，避免残留噪音
const DECAY_INTERVAL_MS = 60_000;
const DECAY_FACTOR = 0.8;
const ZERO_THRESHOLD = 0.3;

// ── 情绪状态（持久化到 localStorage，刷新页面后延续）──

const EMOTION_KEYS = [
  "happy", "excited", "angry", "tsundere",
  "shy", "sad", "surprised", "sleepy",
];

function loadState() {
  const state = {};
  for (const key of EMOTION_KEYS) state[key] = 0;
  try {
    const saved = JSON.parse(localStorage.getItem(STATE_KEY) || "{}");
    for (const key of EMOTION_KEYS) {
      if (typeof saved[key] === "number" && saved[key] > 0) state[key] = saved[key];
    }
  } catch {}
  return state;
}

let emotionState = loadState();

function persistState() {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(emotionState));
  } catch {}
}

/** 当前主导情绪（强度最高的情绪；全低于阈值或无命中 → neutral） */
function dominantEmotion() {
  let best = "neutral";
  let bestValue = ZERO_THRESHOLD;
  for (const key of EMOTION_KEYS) {
    if (emotionState[key] > bestValue) {
      best = key;
      bestValue = emotionState[key];
    }
  }
  return best;
}

/** 周期衰减：每 60s 所有情绪强度 ×0.8，低于阈值的归零 */
function decayEmotions() {
  for (const key of EMOTION_KEYS) {
    emotionState[key] *= DECAY_FACTOR;
    if (emotionState[key] < ZERO_THRESHOLD) emotionState[key] = 0;
  }
  persistState();
  // 情绪全部回落后恢复默认立绘，避免残留上次表情（如 o.o / 生气等）
  if (dominantEmotion() === "neutral") applyExpression(null);
}

// 启动周期衰减（模块加载即生效；页面一直开着就持续回落情绪）
setInterval(decayEmotions, DECAY_INTERVAL_MS);

/** 从文本推断情绪（保留导出，供外部直接用） */
export function detectEmotion(text) {
  if (!text) return "neutral";
  for (const p of PATTERNS) {
    if (p.re.test(text)) return p.emotion;
  }
  return "neutral";
}

/**
 * 将表情应用到同页模型，并广播给控制页（live2d-control.html）。
 * @param {string|null} expression - 表情名；null 表示恢复模型默认立绘
 */
function applyExpression(expression) {
  // 直接驱动同页模型（null = 恢复默认立绘）
  if (window.Live2DApp && window.Live2DApp.ready) {
    try {
      window.Live2DApp.setExpression(expression);
    } catch {}
  }

  // 广播给控制页（不同标签页的 live2d-control.html）
  try {
    const bc = new BroadcastChannel(CHANNEL);
    bc.postMessage({ type: "expr", value: expression });
    bc.close();
  } catch {}
}

/**
 * 触发情绪：命中关键词 → 按来源加权累加到状态，再按主导情绪切换表情。
 * 主页面（同页有 Live2DApp）直接 setExpression；控制页通过 BroadcastChannel 接收。
 * @param {string} source - 触发来源（chat/reminder/greeting）
 * @param {string} text - 用于情绪判断的文本
 * @returns {string|null} 触发的表情名（neutral 返回 null）
 */
export function triggerEmotion(source, text) {
  const detected = detectEmotion(text);
  if (detected !== "neutral") {
    const weight = SOURCE_WEIGHT[source] ?? 2;
    emotionState[detected] = Math.min(10, emotionState[detected] + weight);
    persistState();
  }

  // neutral 不设表情（null）→ 恢复模型默认立绘，而不是切到 o.o
  const expression = dominantEmotion() === "neutral" ? null : EMOTION_EXPRESSION[dominantEmotion()] || null;
  applyExpression(expression);

  return expression;
}

/**
 * 情绪摘要：随聊天请求透传后端，用于微调银狼回复语气。
 * @returns {{ emotion: string, intensity: number } | null} 无情绪时返回 null
 */
export function getEmotionSummary() {
  const emotion = dominantEmotion();
  if (emotion === "neutral") return null;
  return { emotion, intensity: Math.round(emotionState[emotion] * 10) / 10 };
}

/** 与聊天流完成事件配合：回复完成后按文本更新情绪并触发表情 */
export function chatEmotionOnComplete(text) {
  triggerEmotion("chat", text);
}

/** 调试/控制页可用：查看当前情绪状态快照 */
export function getEmotionState() {
  return { ...emotionState, dominant: dominantEmotion() };
}
