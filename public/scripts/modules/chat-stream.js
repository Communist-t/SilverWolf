/**
 * modules/chat-stream.js — SSE 流式对话
 * 负责消息发送、SSE 流解析、流式渲染、中断与重试
 *
 * 现在的回复默认走「长任务」通道：
 *   POST /chat/tasks            → 后台创建任务，立即拿到 taskId
 *   GET  /chat/tasks/:id/stream → 订阅事件流（先回放历史，再实时推送）
 * 这样任务可以在后台连续跑几十轮工具调用，页面刷新/关闭都不会丢；
 * 旧接口 /chat/stream 保留作为兜底（服务端没有任务接口时自动回退）。
 */

import { apiFetch } from "../core/api-client.js";
import {
  getState, setActiveRequest,
} from "../core/store.js";
import { emit, EventNames } from "../core/events.js";
import { appendMessage, appendProcess, appendSource } from "./chat-ui.js";
import { stripThinkingContent } from "../ui/message-renderer.js";
import { clearFilePreview } from "./file-upload.js";
import { showToast } from "../ui/dialogs.js";
import { createSession } from "./session-manager.js";
import { getEmotionSummary } from "./live2d-emotion.js";

// ─── 网络超时与重试配置 ──────────────────────────────────

const STREAM_TIMEOUT_MS = 120_000; // 2 分钟流式超时（仅旧接口）
const MAX_RETRIES = 1;
const RETRY_DELAY_MS = 1000;

/**
 * 带超时的 fetch 包装器
 */
async function fetchWithTimeout(resource, options = {}, timeoutMs = STREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error("请求超时，请检查网络连接")), timeoutMs);

  try {
    const response = await apiFetch(resource, {
      ...options,
      signal: AbortSignal.any([controller.signal, options.signal].filter(Boolean)),
    });
    clearTimeout(timeoutId);
    return response;
  } catch (e) {
    clearTimeout(timeoutId);
    throw e;
  }
}

/**
 * 带重试的 SSE 请求（旧接口 /chat/stream，仅在任务接口不可用时使用）
 */
async function sendMessageWithRetry(message, sessionId, attachments, signal, attempt = 0, emotion = undefined) {
  try {
    const body = { message, sessionId, attachments };
    if (emotion) body.emotion = emotion;
    const response = await fetchWithTimeout("/chat/stream", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    return response;
  } catch (e) {
    if (e.name === "AbortError" && signal?.aborted) {
      throw e; // 用户主动取消，不重试
    }
    if (attempt < MAX_RETRIES && e.message?.includes("超时")) {
      showToast(`网络超时，${RETRY_DELAY_MS / 1000}秒后自动重试...`);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      return sendMessageWithRetry(message, sessionId, attachments, signal, attempt + 1, emotion);
    }
    throw e;
  }
}

// ─── SSE 解析 ────────────────────────────────────────────

function parseSSE(buffer) {
  const events = [];
  const parts = buffer.split("\n\n");
  const rest = parts.pop() ?? "";

  for (const part of parts) {
    const lines = part.split("\n");
    let event = "message";
    let data = "";

    for (const line of lines) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        data += line.slice(5).trim();
      }
    }

    if (data) {
      events.push({ event, data });
    }
  }

  return { events, rest };
}

// ─── 流事件处理 ──────────────────────────────────────────

function formatElapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

function renderTaskMetrics(assistant, metrics) {
  if (!assistant?.setTaskProgress) return;
  assistant.setTaskProgress(
    `长任务运行中 · 第 ${metrics.rounds}/${metrics.maxRounds} 轮 · 工具 ${metrics.toolCalls} 次 · 已用 ${formatElapsed(metrics.elapsedMs)}`
  );
}

async function applyStreamEvents(events, assistant) {
  let completed = false;
  let errorMessage = "";

  for (const item of events) {
    let payload;
    try {
      payload = JSON.parse(item.data);
    } catch {
      continue;
    }

    // 后端事件契约：{ type, name?, content }，SSE event 名 = type
    if (item.event === "done") {
      completed = true;
      // done.content.reply 是服务端清洗后的最终文本（已去掉末尾“来源”行），以它为准重绘
      const finalReply = payload?.content?.reply;
      if (typeof finalReply === "string" && finalReply.trim()) {
        assistant.rawText = finalReply;
        assistant.render(stripThinkingContent(finalReply));
        assistant.prefetchVoice?.();
      }
      break;
    }

    if (item.event === "error") {
      // fatal === false 表示可恢复错误（如联网搜索失败），后面还会有正文，不能中断
      if (payload.fatal === false) {
        appendProcess(assistant.processEl, payload.content ?? "出错了，已跳过该步骤", "tool_decision");
        continue;
      }
      errorMessage =
        typeof payload.content === "string" ? payload.content : "请求出错";
      break;
    }

    // 长任务指标：更新进度徽标
    if (item.event === "task_metrics" && payload.content) {
      renderTaskMetrics(assistant, payload.content);
      continue;
    }

    // 正文增量：仅 delta 事件追加到回复内容
    if (item.event === "delta") {
      if (typeof payload.content === "string") {
        // 首个 token 到达：收起思考动效，换成流式光标
        assistant.setStreaming?.(true);
        // replace 表示 content 是"目前为止的全文"（重连回放时的检查点）
        assistant.rawText = payload.replace ? payload.content : assistant.rawText + payload.content;
        const filtered = stripThinkingContent(assistant.rawText);
        assistant.render(filtered);
      }
      continue;
    }

    // 进程步骤：显示在过程区，不混入正文；同时更新思考状态文案
    if (item.event === "step") {
      if (typeof payload.content === "string") {
        appendProcess(assistant.processEl, payload.content, payload.name || "step");
        const detail = payload.content.trim();
        if (detail) {
          assistant.setThinkingText?.(detail.length > 30 ? `${detail.slice(0, 30)}…` : detail);
        }
      }
      continue;
    }

    // 来源卡片：content 为单个来源对象
    if (item.event === "source" && payload.content) {
      appendSource(assistant.processEl, payload.content);
      continue;
    }

    // 产物入口已经内联在回复正文（文件名 + 打开/下载），不再在消息下面挂卡片
    if (item.event === "artifact") {
      continue;
    }
  }

  return { completed, errorMessage };
}

// ─── 错误处理 ────────────────────────────────────────────

async function responseError(response, fallback) {
  try {
    const payload = await response.clone().json();
    return payload.error || fallback;
  } catch {
    return fallback;
  }
}

// ─── 长任务接口 ──────────────────────────────────────────

async function createTaskRequest(message, sessionId, attachments, emotion) {
  const body = { message, sessionId, attachments };
  if (emotion) body.emotion = emotion;
  const response = await apiFetch("/chat/tasks", {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const error = new Error("任务创建失败");
    error.status = response.status;
    error.payload = await response.json().catch(() => null);
    throw error;
  }
  return response.json();
}

/** 消费一条 SSE 响应，把事件应用到助手消息上 */
async function consumeStream(response, assistant) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;
  let errorMessage = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const parsed = parseSSE(buffer);
    buffer = parsed.rest;

    const outcome = await applyStreamEvents(parsed.events, assistant);
    if (outcome.completed) {
      completed = true;
      break;
    }
    if (outcome.errorMessage) {
      errorMessage = outcome.errorMessage;
      break;
    }
  }

  if (!completed && !errorMessage && buffer.trim()) {
    const parsed = parseSSE(`${buffer}\n\n`);
    const outcome = await applyStreamEvents(parsed.events, assistant);
    if (outcome.completed) completed = true;
    if (outcome.errorMessage && !errorMessage) errorMessage = outcome.errorMessage;
  }

  return { completed, errorMessage };
}

// ─── 发送消息 ────────────────────────────────────────────

export async function sendMessage(message) {
  const chat = document.getElementById("chat");
  const input = document.getElementById("input");
  const sendButton = document.getElementById("send");
  const stopButton = document.getElementById("stop");

  if (!chat || !input) return;

  // 同一会话同时只允许一个任务：已有任务在跑时给出提示
  if (getState("activeRequest")?.taskId) {
    showToast("银狼还在跑上一个长任务，等它跑完或者先点停止。");
    return;
  }

  input.value = "";
  input.disabled = true;
  if (sendButton) sendButton.disabled = true;
  if (stopButton) stopButton.disabled = false;

  // 移除欢迎页（新会话空态），避免消息出现在欢迎区下方
  chat.querySelectorAll(".empty-state").forEach((el) => el.remove());

  // 若当前没有激活会话（例如刚删除当前会话回到空态），先新建一个会话，
  // 避免消息落到空的 sessionId；createSession 内部会持久化 id 并渲染列表。
  let sessionId = getState("sessionId");
  if (!sessionId) {
    sessionId = await createSession();
    if (!sessionId) {
      input.disabled = false;
      if (sendButton) sendButton.disabled = false;
      if (stopButton) stopButton.disabled = true;
      return;
    }
  }

  // 读取附件（先取原始 File 对象用于消息显示，再转 base64 用于发送）
  const pendingFiles = getState("pendingFiles") || [];
  const attachments = await readFilesAsAttachments();

  // 追加用户消息（带附件预览，必须调用 render 写入正文）
  const userMsg = appendMessage("user", message, "", pendingFiles);
  userMsg?.render(message);

  // 准备助手占位
  const assistant = appendMessage("assistant");
  // 等待首个 token 期间显示动效 + 计时，避免长任务被误认为卡死
  assistant?.startThinking?.("银狼正在接入…");
  let completed = false;
  let streamFailure = "";

  try {
    const controller = new AbortController();
    const emotion = getEmotionSummary();
    const emotionPayload = emotion
      ? { emotion: emotion.emotion, intensity: emotion.intensity }
      : undefined;

    // 优先走长任务通道；服务端不支持时回退到旧接口
    let taskId = null;
    try {
      const created = await createTaskRequest(message, sessionId, attachments, emotionPayload);
      taskId = created.taskId;
    } catch (error) {
      if (error.status === 409 && error.payload?.taskId) {
        taskId = error.payload.taskId;
      } else if (error.status !== 404 && error.status !== 405) {
        throw error;
      }
    }

    setActiveRequest({ requestId: taskId || crypto.randomUUID(), controller, taskId });

    // 长任务：创建成功后就解锁输入框，任务在后台继续跑
    if (taskId) {
      input.disabled = false;
      if (sendButton) sendButton.disabled = false;
      assistant.setTaskProgress?.("长任务已提交，正在启动…");
    }

    const response = taskId
      ? await apiFetch(`/chat/tasks/${taskId}/stream`, { signal: controller.signal })
      : await sendMessageWithRetry(message, sessionId, attachments, controller.signal, 0, emotionPayload);

    if (!response.ok || !response.body) {
      throw new Error(await responseError(response, "请求失败"));
    }

    const outcome = await consumeStream(response, assistant);
    completed = outcome.completed;
    streamFailure = outcome.errorMessage;

    if (completed) {
      const finalText = stripThinkingContent(assistant.rawText);
      assistant.render(finalText);
      assistant.prefetchVoice?.();
      assistant.container.classList.add("complete");
      emit(EventNames.MESSAGE_STREAM_COMPLETE, { sessionId, text: finalText, segments: assistant.getSegments?.() });
    } else if (streamFailure) {
      assistant.render(streamFailure);
      assistant.container.classList.add("error");
      emit(EventNames.MESSAGE_STREAM_ERROR, { sessionId, error: streamFailure });
    } else {
      // 连接提前结束，未收到完整回复
      const fallbackError = "连接提前结束，未收到完整回复";
      assistant.render(fallbackError);
      assistant.container.classList.add("error");
      emit(EventNames.MESSAGE_STREAM_ERROR, { sessionId, error: fallbackError });
    }

  } catch (e) {
    if (e.name === "AbortError") {
      assistant.container.classList.add("stopped");
      emit(EventNames.MESSAGE_STOP);
    } else {
      // 错误分类与友好提示
      const errorText = e instanceof Error ? e.message : "网络请求失败";
      const status = typeof e?.status === "number" ? e.status : 0;
      let userMessage = errorText;

      if (errorText.includes("超时")) {
        userMessage = "⏱ 请求超时，银狼可能需要更多时间处理。请稍后重试，或尝试简化问题。";
      } else if (errorText.includes("Failed to fetch") || errorText.includes("NetworkError")) {
        userMessage = "📡 网络连接异常，请检查网络后重试。";
      } else if (status === 401 || status === 403) {
        userMessage = "🔒 登录状态已过期，请重新登录。";
      } else if (status >= 500) {
        userMessage = "🔧 服务器暂时繁忙，请稍后重试。";
      }

      assistant.render(userMessage);
      assistant.container.classList.add("error");
      emit(EventNames.MESSAGE_STREAM_ERROR, { sessionId: getState("sessionId"), error: errorText });

      // 开发环境打印详细错误
      if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
        console.error('[chat-stream] Error:', e);
      }
    }
  } finally {
    assistant?.stopThinking?.();
    assistant?.setStreaming?.(false);
    assistant?.clearTaskProgress?.();
    setActiveRequest(null);
    input.disabled = false;
    if (sendButton) sendButton.disabled = false;
    if (stopButton) stopButton.disabled = true;
    // 发送完成后清理待上传文件和预览区
    clearFilePreview();
    input.focus();
  }
}

// ─── 断线重连：页面刷新后挂回正在运行的任务 ──────────────

const RESUME_SHOWN_KEY = "silver-wolf-task-resume-shown";

function resumeShown(taskId) {
  try {
    return localStorage.getItem(`${RESUME_SHOWN_KEY}:${taskId}`) === "1";
  } catch {
    return false;
  }
}

function markResumeShown(taskId) {
  try {
    localStorage.setItem(`${RESUME_SHOWN_KEY}:${taskId}`, "1");
  } catch {
    // 忽略隐私模式下的存储失败
  }
}

function isRecent(iso, hours = 24) {
  if (!iso) return false;
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return false;
  return Date.now() - time < hours * 3600_000;
}

/** 把某个任务的事件流接到指定助手消息上 */
async function streamTaskInto(taskId, assistant, sessionId) {
  const controller = new AbortController();
  setActiveRequest({ requestId: taskId, controller, taskId });
  const stopButton = document.getElementById("stop");
  if (stopButton) stopButton.disabled = false;

  try {
    const response = await apiFetch(`/chat/tasks/${taskId}/stream`, {
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      assistant.render("任务事件流不可用，请刷新页面重试");
      assistant.container.classList.add("error");
      return false;
    }
    const outcome = await consumeStream(response, assistant);
    if (outcome.completed) {
      const finalText = stripThinkingContent(assistant.rawText);
      assistant.render(finalText);
      assistant.prefetchVoice?.();
      assistant.container.classList.add("complete");
      emit(EventNames.MESSAGE_STREAM_COMPLETE, { sessionId, text: finalText, segments: assistant.getSegments?.() });
    } else if (outcome.errorMessage) {
      assistant.render(outcome.errorMessage);
      assistant.container.classList.add("error");
    }
    return outcome.completed;
  } catch (error) {
    if (error.name !== "AbortError") {
      assistant.render(error instanceof Error ? error.message : "任务连接中断");
      assistant.container.classList.add("error");
    }
    return false;
  } finally {
    assistant?.stopThinking?.();
    assistant?.setStreaming?.(false);
    assistant?.clearTaskProgress?.();
    setActiveRequest(null);
    if (stopButton) stopButton.disabled = true;
  }
}

/** 没有进行中的任务时，看看有没有被中断、可以续跑的任务 */
async function offerInterruptedTask(sessionId) {
  let tasks = [];
  try {
    const response = await apiFetch(`/chat/tasks?sessionId=${encodeURIComponent(sessionId)}`, {
      cache: "no-store",
    });
    if (!response.ok) return false;
    const payload = await response.json();
    tasks = payload.tasks ?? [];
  } catch {
    return false;
  }

  const task = tasks.find(
    (item) => item.status === "interrupted" && isRecent(item.finishedAt) && !resumeShown(item.id)
  );
  if (!task) return false;

  const chat = document.getElementById("chat");
  if (!chat) return false;
  chat.querySelectorAll(".empty-state").forEach((el) => el.remove());

  const userMsg = appendMessage("user", task.message);
  userMsg?.render(task.message);

  const assistant = appendMessage("assistant");
  const prefix = task.reply ? `${task.reply}\n\n---\n` : "";
  assistant.render(
    `${prefix}上次的长任务被中断了（已完成 ${task.rounds} 轮、${task.toolCalls} 次工具调用）。要我接着跑吗？`
  );

  const button = document.createElement("button");
  button.type = "button";
  button.className = "resume-task-btn";
  button.textContent = "继续这个任务";
  assistant.contentEl.appendChild(button);

  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "正在续跑…";
    markResumeShown(task.id);
    try {
      const response = await apiFetch(`/chat/tasks/${task.id}/resume`, { method: "POST" });
      if (!response.ok) throw new Error("续跑失败");
      const payload = await response.json();
      button.remove();
      assistant.render("");
      assistant.startThinking?.("正在续跑…");
      assistant.setTaskProgress?.("长任务已续跑，正在恢复…");
      await streamTaskInto(payload.taskId, assistant, sessionId);
    } catch (error) {
      button.disabled = false;
      button.textContent = "继续这个任务";
      showToast(error instanceof Error ? error.message : "续跑失败");
    }
  });

  return true;
}

export async function attachRunningTask(sessionId) {
  if (!sessionId) return false;
  if (getState("activeRequest")?.taskId) return false;

  let info = null;
  try {
    const response = await apiFetch(`/chat/tasks/active?sessionId=${encodeURIComponent(sessionId)}`, {
      cache: "no-store",
    });
    if (!response.ok) return false;
    info = await response.json();
  } catch {
    return false;
  }

  if (!info?.task) {
    return offerInterruptedTask(sessionId);
  }

  const chat = document.getElementById("chat");
  if (!chat) return false;
  chat.querySelectorAll(".empty-state").forEach((el) => el.remove());

  // 任务还在跑：用户消息也还没落库，这里补画出来
  const userMsg = appendMessage("user", info.task.message);
  userMsg?.render(info.task.message);

  const assistant = appendMessage("assistant");
  assistant?.startThinking?.("正在恢复长任务…");
  assistant?.setTaskProgress?.("长任务运行中 · 正在恢复进度…");

  return streamTaskInto(info.task.id, assistant, sessionId);
}

/** 停止按钮：既断开本地 SSE，也取消服务端任务 */
export async function cancelActiveTask() {
  const { taskId, controller } = getState("activeRequest") || {};
  if (taskId) {
    try {
      await apiFetch(`/chat/tasks/${taskId}/cancel`, { method: "POST" });
    } catch {
      // 取消失败不阻塞本地中断
    }
  }
  controller?.abort();
}

// ─── 附件读取 ────────────────────────────────────────────

async function readFilesAsAttachments() {
  const pendingFiles = getState("pendingFiles") || [];
  const attachments = [];

  for (const file of pendingFiles) {
    try {
      const buffer = await file.arrayBuffer();
      const base64 = btoa(
        new Uint8Array(buffer).reduce((data, byte) => data + String.fromCharCode(byte), "")
      );
      attachments.push({
        name: file.name,
        type: file.type,
        size: file.size,
        data: base64,
      });
    } catch {
      // skip unreadable files
    }
  }

  return attachments;
}

// ─── 重试 ────────────────────────────────────────────────

export async function retryLastMessage() {
  const chat = document.getElementById("chat");
  if (!chat) return;

  const messages = [...chat.querySelectorAll(".message.user, .message.assistant")];
  const lastUserMsg = messages.find((m) => m.dataset.role === "user");
  if (!lastUserMsg) return;

  const text = lastUserMsg.querySelector(".message-content")?.textContent ?? "";
  await sendMessage(text);
}

export { parseSSE, applyStreamEvents, responseError };