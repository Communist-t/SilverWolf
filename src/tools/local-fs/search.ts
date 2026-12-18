/**
 * 本地文件检索 —— 目录浏览、文件名匹配、内容正则搜索
 *
 * 设计参照 claude-code-deep-dive/09-文件操作工具详解.md 的 GlobTool / GrepTool：
 * - 递归遍历时跳过受保护目录、符号链接与二进制文件，并设置文件数 / 深度 / 体积上限；
 * - grep 支持 content / files_with_matches / count 三种输出，行号 + 可选上下文行；
 * - 输出有总长度预算，超限截断并提示缩小范围。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { LocalFsError, displayPath, getLocalFsSettings, isDeniedPath, resolveLocalPath } from "./paths.js";
import { logger } from "../../logger.js";

const MAX_WALK_DEPTH = 12;
const MAX_SCANNED_FILES = 5_000;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 30_000;
const DEFAULT_HEAD_LIMIT = 100;
const BINARY_EXTENSIONS = new Set([
  ".exe", ".dll", ".so", ".dylib", ".bin", ".zip", ".7z", ".rar", ".gz", ".png", ".jpg",
  ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".mp3", ".wav", ".mp4", ".mkv", ".mov",
  ".woff", ".woff2", ".ttf", ".otf", ".docx", ".xlsx", ".pptx", ".pdf", ".class", ".jar",
  ".pyc", ".wasm", ".db", ".sqlite", ".sqlite3", ".lock",
]);

/* ── 目录树 ─────────────────────────────────────────────── */

export interface ListDirArgs {
  path: string;
  depth?: number;
  limit?: number;
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 列出目录内容（受控的浅层目录树）。
 */
export async function listLocalDirectory(args: ListDirArgs): Promise<string> {
  const settings = getLocalFsSettings();
  if (!settings.enabled) {
    throw new LocalFsError("本地文件读取功能已被停用（LOCAL_FS_ENABLED=false）。");
  }

  const started = Date.now();
  const resolved = resolveLocalPath(args.path);
  const root = resolved.absolute;

  let stat;
  try {
    stat = statSync(root);
  } catch {
    throw new LocalFsError(`目录不存在：${root}`);
  }
  if (!stat.isDirectory()) {
    throw new LocalFsError(`这不是目录：${root}\n如果要读文件内容，请用 read_file。`);
  }

  const depth =
    Number.isFinite(args.depth) && Number(args.depth) > 0 ? Math.min(Math.floor(Number(args.depth)), 3) : 1;
  const limit =
    Number.isFinite(args.limit) && Number(args.limit) > 0 ? Math.min(Math.floor(Number(args.limit)), 500) : 200;

  const lines: string[] = [];
  let truncated = false;
  let totalEntries = 0;

  const walk = (dir: string, level: number, prefix: string): void => {
    if (level > depth || truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      lines.push(`${prefix}（无法读取该目录）`);
      return;
    }
    const visible = entries
      .filter((entry) => !entry.isSymbolicLink())
      .filter((entry) => !isDeniedPath(join(dir, entry.name)))
      .sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1;
        const bDir = b.isDirectory() ? 0 : 1;
        return aDir - bDir || a.name.localeCompare(b.name);
      });
    const hiddenCount = entries.length - visible.length;

    for (const entry of visible) {
      if (lines.length >= limit) {
        truncated = true;
        return;
      }
      totalEntries += 1;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        lines.push(`${prefix}${entry.name}/`);
        if (level < depth) walk(full, level + 1, `${prefix}  `);
      } else {
        let size = "未知大小";
        try {
          size = humanSize(statSync(full).size);
        } catch {
          // 保留默认值
        }
        lines.push(`${prefix}${entry.name}  (${size})`);
      }
    }
    if (hiddenCount > 0 && level === 1) {
      lines.push(`${prefix}（已隐藏 ${hiddenCount} 项受保护内容：.env、.git、node_modules 等）`);
    }
  };

  walk(root, 1, "");

  const header =
    `【目录】${displayPath(root, resolved.root)}\n` +
    `【绝对路径】${root}\n` +
    `【信息】深度 ${depth}，共列出 ${lines.length} 项`;

  const result = [header, "", ...lines];
  if (truncated) {
    result.push("", `【截断】条目超过上限（${limit}），请缩小 depth 或对子目录单独 list_dir。`);
  }

  logger.info("local-fs", "list_dir", {
    path: root,
    depth,
    entries: totalEntries,
    durationMs: Date.now() - started,
  });

  return result.join("\n");
}

/* ── glob 匹配 ──────────────────────────────────────────── */

/** 把简单 glob（* ? **）编译成正则 */
export function globToRegExp(glob: string): RegExp {
  let pattern = "^";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === "*") {
      if (glob[index + 1] === "*") {
        const after = glob[index + 2];
        if (after === "/" || after === "\\") {
          pattern += "(?:.*[/\\\\])?";
          index += 2;
          continue;
        }
        pattern += ".*";
        index += 1;
        continue;
      }
      pattern += "[^/\\\\]*";
      continue;
    }
    if (char === "?") {
      pattern += "[^/\\\\]";
      continue;
    }
    if (char === "/" || char === "\\") {
      pattern += "[/\\\\]";
      continue;
    }
    if ("\\^$.|+()[]{}".includes(char)) {
      pattern += `\\${char}`;
      continue;
    }
    pattern += char;
  }
  return new RegExp(`${pattern}$`, "i");
}

/* ── 内容搜索 ───────────────────────────────────────────── */

export interface SearchFilesArgs {
  pattern: string;
  path: string;
  glob?: string;
  output_mode?: "content" | "files_with_matches" | "count";
  ignore_case?: boolean;
  context_lines?: number;
  head_limit?: number;
}

interface FileHit {
  relative: string;
  /** 文件全部行（仅 content 模式保留） */
  lines?: string[];
  /** 命中的行号（1 起始） */
  matchLines: number[];
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 4_096).includes(0);
}

function decodeText(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder("gbk").decode(buffer);
    } catch {
      return buffer.toString("utf8");
    }
  }
}

/**
 * 在目录中按正则搜索文件内容。
 */
export async function searchLocalFiles(args: SearchFilesArgs): Promise<string> {
  const settings = getLocalFsSettings();
  if (!settings.enabled) {
    throw new LocalFsError("本地文件读取功能已被停用（LOCAL_FS_ENABLED=false）。");
  }

  const started = Date.now();
  const rawPattern = String(args.pattern ?? "");
  if (!rawPattern) {
    throw new LocalFsError("搜索内容不能为空，请提供正则表达式或要查找的文本。");
  }

  let regex: RegExp;
  let usedLiteral = false;
  // 正则来自模型输出（可被提示注入），限制长度并拒绝高危回溯结构，避免 ReDoS 卡死事件循环
  const MAX_PATTERN_LENGTH = 200;
  if (rawPattern.length > MAX_PATTERN_LENGTH) {
    throw new LocalFsError(
      `搜索表达式过长（${rawPattern.length} 字符，上限 ${MAX_PATTERN_LENGTH}）：请缩小范围，例如只查关键词或短正则。`
    );
  }
  if (/\([^)]*[+*][^)]*\)\s*[+*]/.test(rawPattern)) {
    throw new LocalFsError(
      "搜索表达式包含可能导致灾难性回溯的嵌套量词（如 (a+)+），请改写为更简单的模式。"
    );
  }
  try {
    regex = new RegExp(rawPattern, args.ignore_case ? "i" : "");
  } catch {
    // 不是合法正则就按字面量搜索，避免模型因括号等字符被拒
    const escaped = rawPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(escaped, args.ignore_case ? "i" : "");
    usedLiteral = true;
  }

  const resolved = resolveLocalPath(args.path);
  const root = resolved.absolute;
  const stat = (() => {
    try {
      return statSync(root);
    } catch {
      throw new LocalFsError(`路径不存在：${root}`);
    }
  })();

  const isDirectory = stat.isDirectory();
  const glob = args.glob ? globToRegExp(String(args.glob)) : null;
  const outputMode = args.output_mode ?? "content";
  const contextLines = Number.isFinite(args.context_lines)
    ? Math.min(Math.max(Math.floor(Number(args.context_lines)), 0), 5)
    : 0;
  const headLimit = Number.isFinite(args.head_limit)
    ? Math.min(Math.max(Math.floor(Number(args.head_limit)), 1), 500)
    : DEFAULT_HEAD_LIMIT;

  const hits: FileHit[] = [];
  let scanned = 0;
  let matchCount = 0;
  let filesWithMatches = 0;
  let truncated = false;
  const hardMatchBudget = headLimit * 10;

  const searchFile = (absolute: string, relative: string): void => {
    const name = basename(absolute).toLowerCase();
    const dot = name.lastIndexOf(".");
    const ext = dot >= 0 ? name.slice(dot) : "";
    if (BINARY_EXTENSIONS.has(ext)) return;
    if (glob) {
      const normalized = relative.replace(/\\/g, "/");
      if (!glob.test(normalized) && !glob.test(basename(absolute))) return;
    }

    let buffer: Buffer;
    try {
      const size = statSync(absolute).size;
      if (size > MAX_SEARCH_FILE_BYTES || size === 0) return;
      buffer = readFileSync(absolute);
    } catch {
      return;
    }
    if (looksBinary(buffer)) return;

    const lines = decodeText(buffer).split(/\r?\n/);
    const matchLines: number[] = [];
    for (let index = 0; index < lines.length; index += 1) {
      regex.lastIndex = 0;
      if (!regex.test(lines[index])) continue;
      matchCount += 1;
      matchLines.push(index + 1);
      if (matchCount >= hardMatchBudget) {
        truncated = true;
        break;
      }
    }
    if (matchLines.length > 0) {
      filesWithMatches += 1;
      hits.push({
        relative,
        matchLines,
        lines: outputMode === "content" ? lines : undefined,
      });
    }
  };

  const walk = (dir: string, level: number): void => {
    if (level > MAX_WALK_DEPTH || truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink() || isDeniedPath(full)) continue;
      if (entry.isDirectory()) {
        walk(full, level + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (scanned >= MAX_SCANNED_FILES) {
        truncated = true;
        return;
      }
      scanned += 1;
      searchFile(full, displayPath(full, root));
    }
  };

  if (isDirectory) {
    walk(root, 1);
  } else {
    searchFile(root, displayPath(root, resolved.root));
  }

  const header =
    `【搜索】/${rawPattern}/${args.ignore_case ? "i" : ""} 于 ${displayPath(root, resolved.root)}\n` +
    `【绝对路径】${root}\n` +
    `【统计】匹配 ${matchCount} 处，命中文件 ${filesWithMatches} 个，扫描文件 ${scanned} 个` +
    (usedLiteral ? "（表达式非法，已按字面量搜索）" : "");

  if (matchCount === 0) {
    logger.info("local-fs", "search_files", {
      path: root,
      pattern: rawPattern,
      matches: 0,
      durationMs: Date.now() - started,
    });
    return `${header}\n\n没有找到匹配内容。可以放宽 pattern、去掉 glob 过滤，或用 list_dir 查看目录结构。`;
  }

  const body: string[] = [];
  let used = 0;
  const push = (line: string): boolean => {
    if (used + line.length + 1 > MAX_OUTPUT_CHARS) return false;
    used += line.length + 1;
    body.push(line);
    return true;
  };

  if (outputMode === "files_with_matches") {
    for (const hit of hits) {
      if (!push(hit.relative)) {
        truncated = true;
        break;
      }
    }
  } else if (outputMode === "count") {
    for (const hit of hits) {
      if (!push(`${hit.relative}: ${hit.matchLines.length}`)) {
        truncated = true;
        break;
      }
    }
  } else {
    let shown = 0;
    for (const hit of hits) {
      if (!push(`\n${hit.relative}`)) {
        truncated = true;
        break;
      }
      const lines = hit.lines ?? [];
      const matchSet = new Set(hit.matchLines);
      const ranges: Array<[number, number]> = [];
      for (const lineNumber of hit.matchLines) {
        if (shown >= headLimit) {
          truncated = true;
          break;
        }
        const start = Math.max(1, lineNumber - contextLines);
        const finish = Math.min(lines.length, lineNumber + contextLines);
        const last = ranges[ranges.length - 1];
        if (last && start <= last[1] + 1) {
          last[1] = Math.max(last[1], finish);
        } else {
          ranges.push([start, finish]);
        }
        shown += 1;
      }
      for (const [start, finish] of ranges) {
        for (let lineNumber = start; lineNumber <= finish; lineNumber += 1) {
          const prefix = matchSet.has(lineNumber) ? `${hit.relative}:${lineNumber}: ` : `${hit.relative}-${lineNumber}- `;
          const text = lines[lineNumber - 1] ?? "";
          const clamped = text.length > 400 ? `${text.slice(0, 400)}…` : text;
          if (!push(`${prefix}${clamped}`)) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
  }

  if (truncated) {
    body.push("", "【截断】结果超过上限，请缩小目录、加 glob 过滤（如 *.md）或提高 pattern 精度。");
  }

  logger.info("local-fs", "search_files", {
    path: root,
    pattern: rawPattern,
    glob: args.glob ?? "",
    matches: matchCount,
    files: filesWithMatches,
    scanned,
    durationMs: Date.now() - started,
  });

  return [header, ...body].join("\n");
}