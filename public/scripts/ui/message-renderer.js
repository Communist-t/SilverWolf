/**
 * ui/message-renderer.js — 消息渲染
 * 负责 Markdown 渲染、代码块、来源卡片、思考过程等
 */

import { speak, isSpeaking, stopSpeaking } from "../modules/voice.js";
import { showToast } from "./dialogs.js";

/* ─── 段落朗读按钮 ─────────────────────────────────────── */

const READ_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" width="14" height="14" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
const STOP_ICON =
  '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" width="14" height="14" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';

let activeReadBtn = null;

function resetReadBtn(btn) {
  if (!btn) return;
  btn.classList.remove("speaking");
  btn.innerHTML = READ_ICON;
  btn.title = "朗读这段";
  btn.setAttribute("aria-label", "朗读这段");
  btn.setAttribute("aria-pressed", "false");
  if (activeReadBtn === btn) activeReadBtn = null;
}

/**
 * 给一段文字挂上"朗读"按钮：点一次读，播放中再点一次停。
 * 与总开关（自动朗读）互不影响——手动朗读始终允许。
 * @param {HTMLElement} host
 * @param {string} text
 * @param {string} [ttsId] 该段在预生成批次里的 id，用于命中缓存
 */
function attachReadButton(host, text, ttsId) {
  const content = String(text ?? "").trim();
  if (!content) return;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "ai-read-btn";
  btn.innerHTML = READ_ICON;
  btn.title = "朗读这段";
  btn.setAttribute("aria-label", "朗读这段");
  btn.setAttribute("aria-pressed", "false");
  if (ttsId) btn.dataset.ttsId = ttsId;

  btn.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();

    if (activeReadBtn === btn && isSpeaking()) {
      stopSpeaking();
      return;
    }
    if (activeReadBtn && activeReadBtn !== btn) resetReadBtn(activeReadBtn);

    activeReadBtn = btn;
    btn.classList.add("speaking");
    btn.innerHTML = STOP_ICON;
    btn.title = "停止朗读";
    btn.setAttribute("aria-pressed", "true");

    const ok = await speak(content, { force: true, onEnd: () => resetReadBtn(btn) });
    if (!ok) {
      resetReadBtn(btn);
      showToast("朗读失败：语音服务未响应");
    }
  });

  host.appendChild(btn);
}

/** 只允许安全协议，避免模型/工具结果里的 javascript: 或 data: 变成可点击链接 */
function safeHref(value) {
  const raw = String(value ?? "").trim();
  try {
    const url = new URL(raw, window.location.origin);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") {
      return url.href;
    }
  } catch {
    // 解析失败按不安全处理
  }
  return "#";
}

const THINKING_START_PATTERNS = [
  /^<thinking>/i,
  /^<reasoning>/i,
  /^<think>/i,
  /^\<thinking\>/i,
  /^<thought>/i,
];

const META_REASONING_RE = [
  /^<thinking>/i,
  /^<reasoning>/i,
  /^<think>/i,
  /^\<thinking\>/i,
  /^<thought>/i,
];

// ─── 思考内容剥离 ────────────────────────────────────────

function feStartsWithThinking(text) {
  const t = text.trimStart();
  for (const p of THINKING_START_PATTERNS) { if (p.test(t)) return true; }
  return false;
}

function feContainsMetaReasoning(paragraph) {
  return META_REASONING_RE.some((r) => r.test(paragraph.trim()));
}

function feExtractQuotedDialog(text) {
  const patterns = [
    /["「『」】]([^"「』」]+)["」]/g,
    /"([^"]+)"/g,
    /'([^']+)'/g,
  ];
  const matches = [];
  for (const p of patterns) {
    let m;
    while ((m = p.exec(text)) !== null) {
      const c = m[1].trim();
      if (c.length > 2) matches.push(c);
    }
  }
  return matches;
}

function feStripThinkingContent(text) {
  let r = text;
  const thinkingPatterns = [
    /^<thinking>[\s\S]*?<\/thinking>/i,
    /^<reasoning>[\s\S]*?<\/reasoning>/i,
    /^<think>[\s\S]*?<\/think>/i,
  ];
  for (const tp of thinkingPatterns) {
    r = r.replace(tp, "");
  }
  if (r.trim().startsWith("<thinking>") || r.trim().startsWith("<think>")) {
    const paras = r.split(/\n{2,}/);
    let startIdx = -1;
    for (let i = paras.length - 1; i >= 0; i--) {
      const para = paras[i].trim();
      if (!feContainsMetaReasoning(para)) {
        startIdx = i;
        break;
      }
    }
    if (startIdx >= 0) {
      const filtered = paras.slice(startIdx).join("\n\n").trim();
      if (filtered.length < r.trim().length * 0.5) {
        const extracted = feExtractQuotedDialog(r);
        if (extracted.length > 0) return extracted.join("\n");
      }
      return filtered;
    }
  }
  return r;
}

// ─── Markdown 渲染 ──────────────────────────────────────

function appendInlineMarkdown(container, source) {
  const normalized = source.replace(/\*\*\s*([^*\n]+?)\s*\*\*/g, "**$1**");
  const tokenPattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[([^\]\n]+)\]\(([^)\n]+)\)|https?:\/\/[^\s)<\]"'`\u00A0。，；：！？]+|www\.[^\s)<\]"'`\u00A0。，；：！？]+|\/files\/[^\s)<\]"'`\u00A0。，；：！？]+)/g;
  let cursor = 0;
  let match;

  while ((match = tokenPattern.exec(normalized)) !== null) {
    if (match.index > cursor) {
      container.appendChild(document.createTextNode(normalized.slice(cursor, match.index)));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      const strong = document.createElement("strong");
      strong.textContent = token.slice(2, -2);
      container.appendChild(strong);
    } else if (token.startsWith("`") && token.endsWith("`")) {
      const inner = token.slice(1, -1);
      // 本地生成目录里的绝对路径：直接点击就能用本机程序打开
      const generatedPath = inner.match(
        /^[A-Za-z]:[\\/][^\n]*[\\/]data[\\/]generated[\\/]([^\\/]+?\.(?:docx|pptx|pdf|md|markdown|txt|csv|xlsx))$/i
      );
      if (generatedPath) {
        const fileLink = document.createElement("a");
        fileLink.href = safeHref(`/files/${encodeURIComponent(generatedPath[1])}/open`);
        fileLink.target = "_blank";
        fileLink.rel = "noopener noreferrer";
        fileLink.textContent = inner;
        fileLink.className = "local-file-link";
        fileLink.title = "点击用本机默认程序打开";
        container.appendChild(fileLink);
      } else {
        const code = document.createElement("code");
        code.textContent = inner;
        container.appendChild(code);
      }
    } else if (token.startsWith("[") && token.includes("](")) {
      const link = document.createElement("a");
      const parts = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      let isDownload = false;
      if (parts) {
        link.href = safeHref(parts[2]);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        // 点击 /files/ 下载链接时只显示文件名；打开链接保留“打开本地文件”文案
        if (parts[2].startsWith("/files/") && !parts[2].endsWith("/open")) {
          let fileName = parts[2].split("/").pop() || parts[1];
          try {
            fileName = decodeURIComponent(fileName);
          } catch {
            // 编码异常时保留原文件名
          }
          link.textContent = fileName;
          link.title = "点击下载";
          isDownload = true;
        } else {
          link.textContent = parts[1];
        }
      }
      container.appendChild(link);
      // 文件链接后面内联补一个“打开”，不用在正文外另挂卡片
      if (isDownload && parts) {
        const openLink = document.createElement("a");
        openLink.href = safeHref(`${parts[2].replace(/\/$/, "")}/open`);
        openLink.target = "_blank";
        openLink.rel = "noopener noreferrer";
        openLink.textContent = "打开";
        openLink.title = "点击用本机默认程序打开";
        container.append(document.createTextNode("（"), openLink, document.createTextNode("）"));
      }
    } else if (token.startsWith("/files/")) {
      // 下载链接只显示文件名，不把 /files/ 和 %E9%93… 编码串摆出来
      let displayName = token.split("/").pop() || token;
      try {
        displayName = decodeURIComponent(displayName);
      } catch {
        // 编码异常时退回原串
      }
      const downloadLink = document.createElement("a");
      downloadLink.href = safeHref(token);
      downloadLink.target = "_blank";
      downloadLink.rel = "noopener noreferrer";
      downloadLink.textContent = displayName;
      downloadLink.title = "点击下载";

      const openLink = document.createElement("a");
      openLink.href = safeHref(`${token.replace(/\/$/, "")}/open`);
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      openLink.textContent = "打开";
      openLink.title = "点击用本机默认程序打开";

      const bracketLeft = document.createTextNode("（");
      const bracketRight = document.createTextNode("）");
      container.append(downloadLink, bracketLeft, openLink, bracketRight);
    } else {
      const href = token.startsWith("www.") ? `https://${token}` : token;
      const link = document.createElement("a");
      link.href = safeHref(href);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = token;
      container.appendChild(link);
    }
    cursor = match.index + token.length;
  }

  if (cursor < normalized.length) {
    container.appendChild(document.createTextNode(normalized.slice(cursor)));
  }
}

function isMarkdownBlockStart(line) {
  return /^#{1,6}\s|^(- |\* |\d+\.)\s|^```|^---+$/i.test(line);
}

function formatCompactPython(source) {
  const code = source.trim();
  const statements = code.split(";").map((s) => s.trim()).filter(Boolean);
  const formatted = [];
  const blockStack = [];
  for (const statement of statements) {
    const keyword = statement.match(/^([A-Za-z_]+)/)?.[1] ?? "";
    if (["try", "except", "if", "elif", "else", "for", "while", "with"].includes(keyword)) {
      blockStack.push(keyword);
    }
    const indent = "    ".repeat(blockStack.length);
    const line = `${indent}${statement}`;
    formatted.push(line);
  }
  return formatted.join("\n");
}

function formatCodeBlock(source, language) {
  const normalized = String(source ?? "").replace(/^\n+|\n+$/g, "");
  return normalized;
}

// ─── 代码块下载：语言映射文件扩展名 ─────────────────────
function getCodeFileExtension(language) {
  const lang = String(language || "").toLowerCase().trim();
  const map = {
    html: ".html", htm: ".html",
    css: ".css",
    javascript: ".js", js: ".js", jsx: ".jsx",
    typescript: ".ts", ts: ".ts", tsx: ".tsx",
    python: ".py", py: ".py",
    json: ".json",
    yaml: ".yml", yml: ".yml",
    xml: ".xml",
    sql: ".sql",
    bash: ".sh", sh: ".sh", shell: ".sh",
    java: ".java",
    c: ".c", cpp: ".cpp", "c++": ".cpp",
    csharp: ".cs", cs: ".cs",
    go: ".go",
    rust: ".rs", rs: ".rs",
    php: ".php",
    ruby: ".rb", rb: ".rb",
    swift: ".swift",
    kotlin: ".kt", kt: ".kt",
    scala: ".scala",
    r: ".r",
    perl: ".pl",
    lua: ".lua",
    dart: ".dart",
    vue: ".vue",
    markdown: ".md", md: ".md",
    plaintext: ".txt", text: ".txt", txt: ".txt",
    csv: ".csv",
    ini: ".ini", conf: ".conf", config: ".conf",
    dockerfile: ".dockerfile",
  };
  return map[lang] || ".txt";
}
function appendCodeBlock(container, language, source) {
  const wrapper = document.createElement("div");
  wrapper.className = "markdown-code-block";

  const header = document.createElement("div");
  header.className = "markdown-code-header";
  const langSpan = document.createElement("span");
  langSpan.className = "code-lang";
  langSpan.textContent = language || "code";
  header.appendChild(langSpan);

  const copyBtn = document.createElement("button");
  copyBtn.className = "code-copy-btn";
  copyBtn.type = "button";
  copyBtn.textContent = "复制";
  copyBtn.addEventListener("click", async () => {
    const markCopied = () => {
      copyBtn.textContent = "已复制";
      copyBtn.classList.add("copied");
      setTimeout(() => {
        copyBtn.textContent = "复制";
        copyBtn.classList.remove("copied");
      }, 1500);
    };
    const markFailed = () => {
      copyBtn.textContent = "复制失败";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1500);
    };
    // 优先用 Clipboard API
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(source);
        markCopied();
        return;
      } catch { /*  fall through to fallback */ }
    }
    // 兜底：临时 textarea + execCommand
    try {
      const ta = document.createElement("textarea");
      ta.value = source;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-9999px";
      ta.style.left = "-9999px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (ok) { markCopied(); } else { markFailed(); }
    } catch {
      markFailed();
    }
  });
  header.appendChild(copyBtn);

  // 下载按钮
  const downloadBtn = document.createElement("button");
  downloadBtn.className = "code-download-btn";
  downloadBtn.type = "button";
  downloadBtn.textContent = "下载";
  downloadBtn.addEventListener("click", () => {
    const ext = getCodeFileExtension(language);
    const blob = new Blob([source], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `code${ext}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    downloadBtn.textContent = "已下载";
    downloadBtn.classList.add("downloaded");
    setTimeout(() => {
      downloadBtn.textContent = "下载";
      downloadBtn.classList.remove("downloaded");
    }, 1500);
  });
  header.appendChild(downloadBtn);
  wrapper.appendChild(header);

  const pre = document.createElement("pre");
  const code = document.createElement("code");
  const safeLanguage = language.replace(/[^A-Za-z0-9_+-]/g, "");
  code.className = `language-${safeLanguage}`;
  code.textContent = source;
  pre.appendChild(code);
  wrapper.appendChild(pre);

  container.appendChild(wrapper);
}

/**
 * 渲染助手 Markdown 消息到容器
 * @param {HTMLElement} container - 目标容器
 * @param {string} source - Markdown 文本
 * @param {{ collect?: Array<{id: string, text: string}> }} [options]
 *        collect：把每个可朗读段落登记进去，供渲染完成后批量预生成语音
 * @returns {HTMLElement} - 返回创建的 article 元素
 */
export function renderAssistantMarkdown(container, source, options = {}) {
  const collect = Array.isArray(options.collect) ? options.collect : null;
  let segSeq = 0;

  /** 登记一段可朗读文本，返回它的 id */
  const registerSegment = (text) => {
    if (!collect) return undefined;
    const id = `seg-${segSeq++}`;
    collect.push({ id, text });
    return id;
  };

  // 历史消息里旧格式的末尾“来源：”行也不展示
  const cleanedSource = String(source ?? "")
    .replace(/\r\n?/g, "\n")
    .trimEnd()
    .replace(/\n+\s*(?:来源|参考来源|信息来源)[：:][^\n]*$/u, "");
  const lines = cleanedSource.split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index].trimEnd();

    if (!line) { index++; continue; }

    // 代码块
    const fenceMatch = line.match(/^\s*```([^\s`]*)[ \t]*(.*)$/);
    if (fenceMatch) {
      const language = fenceMatch[1] || "code";
      const openingRemainder = fenceMatch[2] ?? "";
      const codeLines = [];
      if (openingRemainder) codeLines.push(openingRemainder);
      index++;
      while (index < lines.length) {
        const candidate = lines[index];
        const closingMatch = candidate.match(/^(.*?)```\s*$/);
        if (closingMatch) {
          if (closingMatch[1].trim()) codeLines.push(closingMatch[1]);
          index++;
          break;
        }
        codeLines.push(candidate);
        index++;
      }
      const codeSource = codeLines.join("\n");
      appendCodeBlock(container, language, codeSource);
      continue;
    }

    // 标题
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const heading = document.createElement(`h${Math.min(headingMatch[1].length + 1, 4)}`);
      appendInlineMarkdown(heading, headingMatch[2]);
      container.appendChild(heading);
      index++;
      continue;
    }

    // 列表
    const unorderedMatch = line.match(/^\s*[-*•]\s+(.+)$/);
    const orderedMatch = line.match(/^\s*\d+[.)、]\s+(.+)$/);
    if (unorderedMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const list = document.createElement(ordered ? "ol" : "ul");
      while (index < lines.length) {
        const candidate = lines[index].trimEnd();
        const itemMatch = ordered
          ? candidate.match(/^\s*\d+[.)、]\s+(.+)$/)
          : candidate.match(/^\s*[-*•]\s+(.+)$/);
        if (!itemMatch) break;
        const item = document.createElement("li");
        appendInlineMarkdown(item, itemMatch[1]);
        attachReadButton(item, itemMatch[1], registerSegment(itemMatch[1]));
        list.appendChild(item);
        index++;
      }
      container.appendChild(list);
      continue;
    }

    // 段落
    const paragraphLines = [line.trim()];
    while (index + 1 < lines.length && lines[index + 1].trim() && !isMarkdownBlockStart(lines[index + 1])) {
      index++;
      paragraphLines.push(lines[index].trim());
    }
    const paragraph = document.createElement("p");
    const paragraphText = paragraphLines.join(" ");
    appendInlineMarkdown(paragraph, paragraphText);
    attachReadButton(paragraph, paragraphText, registerSegment(paragraphText));
    container.appendChild(paragraph);
    index++;
  }

  return container;
}

/**
 * 从 Markdown 文本中提取纯文本（用于会话标题等）
 */
export function compactConversationText(value, fallback) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 80 ? text.slice(0, 80) + "…" : (text || fallback);
}

/**
 * 尝试剥离思考内容，返回用户可见文本
 */
export function stripThinkingContent(text) {
  if (!text || !feStartsWithThinking(text)) return text;
  return feStripThinkingContent(text);
}
