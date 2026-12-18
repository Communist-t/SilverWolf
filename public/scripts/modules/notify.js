/**
 * modules/notify.js — 主动通知 + 提醒管理（感知层）
 *
 * 1. SSE 事件流：与 /events 保持长连接（fetch + ReadableStream，与聊天流同款解析，
 *    因为需要携带 X-User-Token，EventSource 无法自定义请求头）
 * 2. 提醒管理：列表 / 创建 / 删除（/reminders CRUD）
 * 3. 系统通知：Notification API 展示提醒与问候
 *
 * 事件 → 行为：
 *   reminder  → 系统通知 + 语音播报（若开启）+ Live2D 表情
 *   greeting  → 系统通知 + 聊天区欢迎横幅（若页面开着）
 *   ping      → 心跳，忽略
 */

import { apiFetch } from "../core/api-client.js";
import { speak } from "./voice.js";
import { triggerEmotion } from "./live2d-emotion.js";
import { showToast } from "../ui/dialogs.js";

const NOTIFICATION_PERMISSION_KEY = "silverwolf-notify-enabled";

// ─── 系统通知 ─────────────────────────────────────────────

export function notificationsSupported() {
  return "Notification" in window;
}

export function isNotificationEnabled() {
  try {
    return localStorage.getItem(NOTIFICATION_PERMISSION_KEY) === "1";
  } catch {
    return false;
  }
}

/** 请求通知权限；返回是否已授权 */
export async function requestNotificationPermission() {
  if (!notificationsSupported()) return false;
  try {
    if (Notification.permission === "granted") {
      try { localStorage.setItem(NOTIFICATION_PERMISSION_KEY, "1"); } catch {}
      return true;
    }
    if (Notification.permission === "default") {
      const result = await Notification.requestPermission();
      const ok = result === "granted";
      try { localStorage.setItem(NOTIFICATION_PERMISSION_KEY, ok ? "1" : "0"); } catch {}
      return ok;
    }
    return false;
  } catch {
    return false;
  }
}

/** 弹出一条系统通知（带点击聚焦窗口行为） */
export function notify(title, body) {
  if (!notificationsSupported() || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, {
      body,
      icon: "/assets/silver-wolf-avatar.png",
      tag: "silverwolf-notify",
    });
    n.onclick = () => {
      try { window.focus(); } catch {}
      n.close();
    };
  } catch {
    // 通知失败不影响主流程
  }
}

// ─── 提醒管理 ─────────────────────────────────────────────

/** 拉取提醒列表 */
export async function fetchReminders() {
  const response = await apiFetch("/reminders");
  if (!response.ok) throw new Error("获取提醒失败");
  const data = await response.json();
  return Array.isArray(data.reminders) ? data.reminders : [];
}

/** 创建提醒 */
export async function createReminder({ title, message, remindAt, repeat }) {
  const response = await apiFetch("/reminders", {
    method: "POST",
    body: JSON.stringify({ title, message, remindAt, repeat: repeat || "none" }),
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || "创建提醒失败");
  }
  return response.json();
}

/** 删除（取消）提醒 */
export async function deleteReminder(id) {
  const response = await apiFetch(`/reminders/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || "删除提醒失败");
  }
  return true;
}

// ─── SSE 事件流连接 ───────────────────────────────────────

/** 解析 SSE 缓冲（与聊天流同一格式：event: / data: 行，空行分隔） */
function parseSSE(buffer) {
  const events = [];
  const parts = buffer.split("\n\n");
  const rest = parts.pop() ?? "";
  for (const part of parts) {
    const lines = part.split("\n");
    let event = "message";
    let data = "";
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (data) events.push({ event, data });
  }
  return { events, rest };
}

let eventStreamActive = false;
let eventStreamStopped = false;

/**
 * 建立 /events 长连接，持续接收服务端推送。
 * 断线后自动重连（退避重试，最多持续重试）。
 */
export async function connectEventStream() {
  if (eventStreamActive) return;
  eventStreamActive = true;
  eventStreamStopped = false;

  const retryDelay = () => 3000 + Math.floor(Math.random() * 2000);

  const loop = async () => {
    while (!eventStreamStopped) {
      try {
        const response = await apiFetch("/events", { method: "GET" });
        if (!response.ok || !response.body) {
          throw new Error(`events http ${response.status}`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!eventStreamStopped) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSSE(buffer);
          buffer = parsed.rest;
          for (const item of parsed.events) {
            handleEvent(item);
          }
        }
      } catch (e) {
        // 认证失败则停止重连（401 时 apiFetch 会跳登录页）
        if (e?.message?.includes("401") || e?.message?.includes("登录")) {
          eventStreamStopped = true;
          break;
        }
      }
      if (eventStreamStopped) break;
      await new Promise((resolve) => setTimeout(resolve, retryDelay()));
    }
  };

  void loop();
}

/** 停止事件流（登出/关闭时调用） */
export function disconnectEventStream() {
  eventStreamStopped = true;
  eventStreamActive = false;
}

/** 处理单个 SSE 事件 */
function handleEvent(item) {
  let payload;
  try {
    payload = JSON.parse(item.data || "{}");
  } catch {
    return;
  }

  if (item.event === "reminder" && payload.reminder) {
    const r = payload.reminder;
    const title = r.title || "银狼提醒";
    const body = r.message || "";
    notify(title, body);
    // 语音播报（开关控制）
    void speak(`提醒：${title}。${body}`, { force: isVoiceForced() });
    // Live2D 表情联动
    triggerEmotion("reminder", title + " " + body);
    showToast(`🔔 ${title}`);
  } else if (item.event === "greeting" && payload.content) {
    notify("银狼", payload.content);
    void speak(payload.content, { force: isVoiceForced() });
    triggerEmotion("greeting", payload.content);
  }
  // ping 事件忽略
}

/** 语音播报是否强制（通知场景绕过"自动朗读"开关，仅受通知开关影响） */
function isVoiceForced() {
  // 通知与语音分开控制：提醒/问候播放语音取决于用户是否开启通知。
  // 若用户完全关闭通知，也不播放语音。
  return isNotificationEnabled();
}
