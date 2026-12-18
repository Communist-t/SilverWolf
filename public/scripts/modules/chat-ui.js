/**
 * modules/chat-ui.js — 聊天 UI 辅助函数
 * 消息 DOM 创建与追加（不处理业务逻辑，只负责渲染）
 */

import { renderAssistantMarkdown } from "../ui/message-renderer.js";
import { prefetchAudio, speak } from "./voice.js";

/**
 * 追加一条消息到聊天区
 * @param {"user"|"assistant"} role
 * @param {string} text
 * @param {string} [customLabel]
 * @returns {{ container: HTMLElement, rawText: string, render: Function }}
 */
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]);

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderAttachments(container, attachments) {
  if (!attachments || attachments.length === 0) return;
  const wrap = document.createElement("div");
  wrap.className = "message-attachments";
  for (const file of attachments) {
    const item = document.createElement("div");
    item.className = "msg-attachment";
    if (IMAGE_MIME.has(file.type)) {
      const img = document.createElement("img");
      img.src = URL.createObjectURL(file);
      img.alt = file.name;
      img.className = "msg-attachment-img";
      item.appendChild(img);
    } else {
      const icon = document.createElement("span");
      icon.className = "msg-attachment-icon";
      icon.textContent = "📄";
      item.appendChild(icon);
    }
    const meta = document.createElement("div");
    meta.className = "msg-attachment-meta";
    const name = document.createElement("span");
    name.className = "msg-attachment-name";
    name.textContent = file.name;
    meta.appendChild(name);
    const size = document.createElement("small");
    size.className = "msg-attachment-size";
    size.textContent = formatFileSize(file.size);
    meta.appendChild(size);
    item.appendChild(meta);
    wrap.appendChild(item);
  }
  container.appendChild(wrap);
}

/* ── 思考指示器：三点跳动 + 状态文案 + 计时 ─────────────── */

function createThinkingIndicator() {
  const wrap = document.createElement("div");
  wrap.className = "thinking-indicator";
  wrap.setAttribute("role", "status");
  wrap.setAttribute("aria-live", "polite");

  const dots = document.createElement("span");
  dots.className = "thinking-dots";
  for (let index = 0; index < 3; index += 1) {
    const dot = document.createElement("span");
    dot.className = "thinking-dot";
    dots.appendChild(dot);
  }

  const text = document.createElement("span");
  text.className = "thinking-text";
  text.textContent = "银狼正在接入…";

  const elapsed = document.createElement("span");
  elapsed.className = "thinking-elapsed";
  elapsed.textContent = "0.0s";

  wrap.append(dots, text, elapsed);
  return { wrap, text, elapsed };
}

/** 把流式光标插到最后一段可内联的元素里，看起来像正在打字 */
function appendStreamCaret(content) {
  const caret = document.createElement("span");
  caret.className = "stream-caret";
  caret.setAttribute("aria-hidden", "true");
  const last = content.lastElementChild;
  const inlineTags = new Set(["P", "LI", "H2", "H3", "H4", "H5", "BLOCKQUOTE", "TD"]);
  const target = last && inlineTags.has(last.tagName) ? last : content;
  target.appendChild(caret);
}

export function appendMessage(role, text = "", customLabel = "", attachments = null) {
  const chat = document.getElementById("chat");
  if (!chat) return null;

  const article = document.createElement("article");
  article.className = `message ${role}`;
  article.dataset.role = role;

  // 标签
  const label = document.createElement("span");
  label.className = "message-label";
  label.textContent = customLabel || (role === "user" ? "玩家" : "银狼");
  article.appendChild(label);

  // 思考指示器（默认隐藏，只在等待回复时显示，避免历史消息出现转圈）
  const thinking = role === "assistant" ? createThinkingIndicator() : null;
  if (thinking) {
    thinking.wrap.hidden = true;
    article.appendChild(thinking.wrap);
  }

  // 内容容器（同时挂 content 类以复用现有 markdown 排版样式）
  const content = document.createElement("div");
  content.className = "content message-content";
  article.appendChild(content);

  // 思考过程容器
  const process = role === "assistant" ? document.createElement("div") : null;
  if (process) {
    process.className = "process-container";
    article.appendChild(process);
  }

  chat.appendChild(article);

  // 滚动到底部
  chat.scrollTop = chat.scrollHeight;

  // ── 思考状态机：等待首个 token 前持续显示动效 + 计时 ──
  let thinkingTimer = null;
  let thinkingStartedAt = 0;
  let streaming = false;

  function formatElapsed(ms) {
    const seconds = ms / 1000;
    return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
  }

  // ── 长任务进度徽标：第 N/M 轮 · 工具 X 次 · 已用 mm:ss ──
  let progressEl = null;
  function setTaskProgress(text) {
    if (!progressEl) {
      progressEl = document.createElement("div");
      progressEl.className = "task-progress";
      progressEl.setAttribute("role", "status");
      progressEl.setAttribute("aria-live", "polite");
      article.insertBefore(progressEl, content);
    }
    progressEl.textContent = text;
    progressEl.hidden = false;
  }
  function clearTaskProgress() {
    if (progressEl) progressEl.hidden = true;
  }

  function startThinking(initialText) {
    if (!thinking) return;
    if (initialText) thinking.text.textContent = initialText;
    thinkingStartedAt = performance.now();
    thinking.elapsed.textContent = "0.0s";
    thinking.wrap.hidden = false;
    article.classList.add("thinking");
    if (thinkingTimer) clearInterval(thinkingTimer);
    thinkingTimer = setInterval(() => {
      thinking.elapsed.textContent = formatElapsed(performance.now() - thinkingStartedAt);
    }, 200);
  }

  function setThinkingText(text) {
    if (!thinking || !text) return;
    const next = String(text).trim();
    if (!next || next === thinking.text.textContent) return;
    thinking.text.textContent = next;
    // 重启淡入动画，让状态切换更明显
    thinking.text.classList.remove("is-swapping");
    void thinking.text.offsetWidth;
    thinking.text.classList.add("is-swapping");
  }

  function stopThinking() {
    if (!thinking) return;
    if (thinkingTimer) {
      clearInterval(thinkingTimer);
      thinkingTimer = null;
    }
    thinking.wrap.hidden = true;
    article.classList.remove("thinking");
  }

  function setStreaming(on) {
    if (role !== "assistant") return;
    streaming = Boolean(on);
    article.classList.toggle("streaming", streaming);
    if (streaming) {
      stopThinking();
    } else {
      // 输出结束时把残留的光标元素清掉，避免一直闪
      content.querySelectorAll(".stream-caret").forEach((node) => node.remove());
    }
  }

  // 本轮渲染收集到的可朗读段落（渲染完成后用于批量预生成语音）
  let lastSegments = [];

  // 返回渲染对象
  return {
    container: article,
    contentEl: content,
    processEl: process,
    rawText: "",
    startThinking,
    setThinkingText,
    stopThinking,
    setStreaming,
    setTaskProgress,
    clearTaskProgress,
    /** 拿到当前渲染出的所有段落（只读） */
    getSegments() {
      return lastSegments.slice();
    },
    /**
     * 消息渲染完成后调用：把所有段落一次性预生成语音，
     * 用户点任意一段的朗读按钮都能立刻出声。
     */
    prefetchVoice() {
      if (role !== "assistant" || lastSegments.length === 0) return;
      void prefetchAudio(lastSegments);
    },
    /** 自动朗读整条回复（按段落顺序播放，命中缓存无延迟） */
    async autoRead() {
      if (role !== "assistant") return;
      const segs = lastSegments.filter((s) => s.text && s.text.trim());
      for (const seg of segs) {
        const ok = await speak(seg.text, { force: true });
        if (!ok) return; // 失败已由 speak 弹提示，停止后续段落
      }
    },
    render(newText) {
      if (role === "assistant") {
        // 助手消息用 Markdown 排版（安全 DOM 构建）
        // 每次渲染都重建按钮，同时收集本轮可朗读段落用于语音预生成
        lastSegments = [];
        content.replaceChildren();
        renderAssistantMarkdown(content, newText, { collect: lastSegments });
        if (streaming && newText) appendStreamCaret(content);
      } else {
        content.replaceChildren();
        // 用户消息：先显示附件，再显示文字
        renderAttachments(content, attachments);
        if (newText) {
          const textEl = document.createElement("div");
          textEl.className = "message-text";
          textEl.textContent = newText;
          content.appendChild(textEl);
        }
      }
    },
  };
}

/**
 * 渲染空聊天区（新对话欢迎页）
 */
export function renderEmptyChat() {
  const chat = document.getElementById("chat");
  if (!chat) return;

  const empty = document.createElement("div");
  empty.className = "empty-state";

  // 角色头像
  const avatarWrap = document.createElement("div");
  avatarWrap.className = "welcome-avatar";
  const avatarImg = document.createElement("img");
  avatarImg.src = "/assets/silver-wolf-avatar.png?v=1";
  avatarImg.alt = "银狼";
  avatarImg.draggable = false;
  avatarWrap.appendChild(avatarImg);
  empty.appendChild(avatarWrap);

  // 标题
  const title = document.createElement("h2");
  title.className = "welcome-title";
  title.textContent = "和银狼打个招呼吧";
  empty.appendChild(title);

  // 副标题
  const subtitle = document.createElement("p");
  subtitle.className = "welcome-subtitle";
  subtitle.textContent = "星核猎手的天才骇客 · 破解规则，随时在线";
  empty.appendChild(subtitle);

  // 快捷提问
  const suggestions = [
    "介绍一下你自己",
    "帮我规划一个学习计划",
    "用通俗的话解释一个概念",
    "帮我写一段代码",
  ];
  const chipsWrap = document.createElement("div");
  chipsWrap.className = "welcome-suggestions";
  for (const text of suggestions) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "suggestion-chip";
    chip.textContent = text;
    chip.addEventListener("click", () => {
      const input = document.getElementById("input");
      if (input) {
        input.value = text;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
      }
    });
    chipsWrap.appendChild(chip);
  }
  empty.appendChild(chipsWrap);

  chat.appendChild(empty);
}

/**
 * 追加进程步骤
 */
export function appendProcess(container, text, type = "step") {
  const entry = document.createElement("div");
  entry.className = `process-entry ${type}`;
  entry.textContent = text;
  container?.appendChild(entry);
}

/**
 * 追加产物卡片：文件生成后给出可点击的下载入口
 */
export function appendArtifact(container, artifact) {
  if (!container || !artifact) return;
  const entry = document.createElement("div");
  entry.className = "process-entry artifact";

  const name = artifact.name || "";
  const encodedName = encodeURIComponent(name);
  // 只有 data/generated 下的产物才有 /files 下载与本地打开端点
  const isGenerated =
    (typeof artifact.url === "string" && artifact.url.startsWith("/files/")) ||
    (typeof artifact.path === "string" && /[\\/]data[\\/]generated[\\/]/.test(artifact.path));
  const openHref = name && isGenerated ? `/files/${encodedName}/open` : "";
  const downloadHref = name && isGenerated ? `/files/${encodedName}` : "";

  const label = document.createElement("span");
  label.className = "artifact-label";
  label.textContent = `产物：${name || "文件"}${artifact.size ? `（${artifact.size} 字节）` : ""}`;
  entry.appendChild(label);

  if (openHref) {
    // 卡片主体点一下就用本机默认程序打开（服务端 /open 端点）
    const openLink = document.createElement("a");
    openLink.href = openHref;
    openLink.target = "_blank";
    openLink.rel = "noopener";
    openLink.textContent = "打开文件";
    openLink.className = "artifact-open";
    openLink.title = artifact.path || name;
    entry.appendChild(openLink);

    const link = document.createElement("a");
    link.href = downloadHref;
    link.textContent = "下载";
    link.className = "artifact-download";
    entry.appendChild(link);
  }

  if (artifact.path) {
    const path = document.createElement(openHref ? "a" : "code");
    path.className = "artifact-path";
    path.textContent = artifact.path;
    path.title = "点击用本机默认程序打开";
    if (openHref) {
      path.href = openHref;
      path.target = "_blank";
      path.rel = "noopener";
    }
    entry.appendChild(path);
  }

  container.appendChild(entry);
}

/**
 * 追加来源卡片
 */
export function appendSource(container, source) {
  const entry = document.createElement("div");
  entry.className = "source-card";

  try {
    const url = new URL(source.url);
    entry.textContent = `${url.hostname} — ${source.title}`;
  } catch {
    entry.textContent = source.title || source.url;
  }

  if (source.url) {
    let href = "#";
    try {
      const parsed = new URL(source.url);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") href = parsed.href;
    } catch {
      href = "#";
    }
    const link = document.createElement("a");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "查看来源";
    entry.appendChild(link);
  }

  container?.appendChild(entry);
}
