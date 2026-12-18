/**
 * 本地文件读取 —— 文本分页、编码识别、去重缓存
 *
 * 设计参照 claude-code-deep-dive/09-文件操作工具详解.md 的 FileRead：
 * - 先 stat 再读，超过上限直接报错并给出可用替代方案（比截断更省 token）；
 * - offset / limit 分页 + 行号输出，便于模型精确引用；
 * - 二进制（扩展名或 NUL 字节）拒绝，UTF-8 失败回退 GBK；
 * - 同文件同区间且 mtime 未变时返回“未变化”，避免重复传输；
 * - 文件不存在时给相似文件名提示，别只报 not found。
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { LocalFsError, displayPath, getLocalFsSettings, resolveLocalPath } from "./paths.js";
import { logger } from "../../logger.js";

/** 超过该体积的文件一律拒绝整读，必须先分页或先搜索 */
const HARD_MAX_BYTES = 16 * 1024 * 1024;
/** 单次输出字符预算（约 1 万～3 万 token，按中文估算） */
const MAX_OUTPUT_CHARS = 30_000;
const DEFAULT_LIMIT = 2_000;
const MAX_LIMIT = 5_000;

/** 已知二进制扩展名（图片 / 压缩包 / 可执行文件 / 音视频等） */
const BINARY_EXTENSIONS = new Set([
  ".exe", ".dll", ".so", ".dylib", ".bin", ".obj", ".o", ".a", ".lib",
  ".zip", ".7z", ".rar", ".gz", ".tgz", ".bz2", ".xz", ".tar", ".iso",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff", ".heic",
  ".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".mp4", ".mkv", ".avi", ".mov", ".wmv",
  ".woff", ".woff2", ".ttf", ".otf", ".eot",
  ".docx", ".xlsx", ".pptx", ".pdf", ".psd", ".ai", ".sketch", ".fig",
  ".class", ".jar", ".pyc", ".wasm", ".db", ".sqlite", ".sqlite3",
]);

interface FileReadState {
  mtimeMs: number;
  size: number;
  offset: number;
  limit: number;
}

/** 去重缓存：key 为规范化绝对路径，只保留最近 200 个文件 */
const readFileState = new Map<string, FileReadState>();
const MAX_CACHE_ENTRIES = 200;

function rememberReadState(path: string, state: FileReadState): void {
  if (readFileState.size >= MAX_CACHE_ENTRIES) {
    const oldest = readFileState.keys().next().value;
    if (oldest) readFileState.delete(oldest);
  }
  readFileState.set(path, state);
}

/** 仅供测试：清空去重缓存 */
export function clearReadState(): void {
  readFileState.clear();
}

function decodeText(buffer: Buffer): { text: string; encoding: string } {
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buffer), encoding: "UTF-8" };
  } catch {
    // 中文 Windows 上的老文件常见 GBK 编码
  }
  try {
    return { text: new TextDecoder("gbk").decode(buffer), encoding: "GBK" };
  } catch {
    // 兜底：用替换字符解码，至少可读
  }
  return { text: buffer.toString("utf8"), encoding: "UTF-8(替换非法字节)" };
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8_192);
  return sample.includes(0);
}

/** 文件不存在时，在所在目录里找相似文件名作为提示 */
function suggestSimilarFiles(target: string): string[] {
  try {
    const dir = dirname(target);
    const wanted = basename(target).toLowerCase();
    const stem = wanted.replace(/\.[^.]+$/, "");
    const ext = extname(target).toLowerCase();
    const suggestions = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((name) => {
        const lower = name.toLowerCase();
        if (lower === wanted) return false;
        return (
          (stem.length >= 2 && lower.includes(stem)) ||
          (ext !== "" && lower.endsWith(ext))
        );
      })
      .slice(0, 5)
      .map((name) => join(dir, name));
    return suggestions;
  } catch {
    return [];
  }
}

export interface ReadLocalFileArgs {
  path: string;
  offset?: number;
  limit?: number;
}

/**
 * 读取本地文本文件的一个区间，返回带行号的文本。
 */
export async function readLocalFile(args: ReadLocalFileArgs): Promise<string> {
  const settings = getLocalFsSettings();
  if (!settings.enabled) {
    throw new LocalFsError("本地文件读取功能已被停用（LOCAL_FS_ENABLED=false）。");
  }

  const started = Date.now();
  const resolved = resolveLocalPath(args.path);
  const target = resolved.absolute;

  let stat;
  try {
    stat = statSync(target);
  } catch {
    const similar = suggestSimilarFiles(target);
    const hint =
      similar.length > 0
        ? `\n同目录下相似的文件：\n${similar.map((item) => `- ${item}`).join("\n")}`
        : "\n可以用 list_dir 查看该目录下真实存在的文件。";
    throw new LocalFsError(`文件不存在：${target}${hint}`);
  }

  if (stat.isDirectory()) {
    throw new LocalFsError(`这是一个目录，不是文件：${target}\n请改用 list_dir 列出目录内容。`);
  }
  if (!stat.isFile()) {
    throw new LocalFsError(`不支持读取该类型对象（不是普通文件）：${target}`);
  }

  const extension = extname(target).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) {
    throw new LocalFsError(
      `不支持读取二进制文件（${extension}）：${target}\n当前只支持纯文本类文件，如 .md / .txt / .json / .ts / .py / .html / .csv。`
    );
  }

  const offset = Number.isFinite(args.offset) && Number(args.offset) > 0 ? Math.floor(Number(args.offset)) : 1;
  const limit =
    Number.isFinite(args.limit) && Number(args.limit) > 0
      ? Math.min(Math.floor(Number(args.limit)), MAX_LIMIT)
      : DEFAULT_LIMIT;

  // 大文件：无论是否指定 offset 都不能整读进内存（offset 只影响切片，读文件本身还是全量）。
  // 超过 maxReadBytes 就要求走 search_files，或显式分段但没有硬上限会 OOM。
  if (stat.size > settings.maxReadBytes) {
    if (stat.size > HARD_MAX_BYTES) {
      throw new LocalFsError(
        `文件超过硬上限（${(HARD_MAX_BYTES / 1024 / 1024).toFixed(0)} MB），不支持读取：${target}\n请用 search_files 检索内容。`
      );
    }
    if (args.offset === undefined) {
      throw new LocalFsError(
        `文件过大（${(stat.size / 1024).toFixed(1)} KB，上限 ${(settings.maxReadBytes / 1024).toFixed(0)} KB）：${target}\n` +
          `请分批读取：用 offset / limit 指定行区间（例如 offset=1, limit=200），或先用 search_files 定位关键行。`
      );
    }
  }

  // 去重：同文件、同区间、mtime 未变 → 直接告诉模型内容没变
  const cached = readFileState.get(target);
  if (
    cached &&
    cached.offset === offset &&
    cached.limit === limit &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    const end = Math.min(offset + limit - 1, Math.max(offset - 1, 0));
    return (
      `【文件未变化】${target}\n自上次读取后该文件未被修改（第 ${offset}-${end} 行）。` +
      `如需重新确认内容，请换一个 offset / limit，或先用 search_files 定位目标行。`
    );
  }

  const buffer = readFileSync(target);
  if (looksBinary(buffer)) {
    throw new LocalFsError(
      `文件看起来是二进制（包含 NUL 字节），无法按文本读取：${target}\n如需提取内容，请先转换为文本格式。`
    );
  }

  const { text, encoding } = decodeText(buffer);
  const rawLines = text.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const total = rawLines.length;

  if (total === 0) {
    return `【空文件】${target}（0 字节内容，无可读取的文本行）`;
  }
  if (offset > total) {
    return `【读取越界】${target} 只有 ${total} 行，offset=${offset} 超出范围。请用 1-${total} 之间的 offset。`;
  }

  const end = Math.min(offset + limit - 1, total);
  const selected = rawLines.slice(offset - 1, end);

  const width = String(end).length;
  const lines: string[] = [];
  let used = 0;
  let renderedEnd = offset - 1;
  for (let index = 0; index < selected.length; index += 1) {
    const lineNumber = offset + index;
    const rendered = `${String(lineNumber).padStart(width, " ")}\t${selected[index]}`;
    // 单行过长时截断，避免一行撑爆预算
    const clamped = rendered.length > 2_000 ? `${rendered.slice(0, 2_000)}…（本行已截断）` : rendered;
    if (used + clamped.length + 1 > MAX_OUTPUT_CHARS) break;
    used += clamped.length + 1;
    lines.push(clamped);
    renderedEnd = lineNumber;
  }

  const header =
    `【文件】${displayPath(target, resolved.root)}\n` +
    `【绝对路径】${target}\n` +
    `【信息】共 ${total} 行，编码 ${encoding}，大小 ${(stat.size / 1024).toFixed(1)} KB，本次显示第 ${offset}-${renderedEnd} 行`;

  const parts = [header, "", ...lines];
  if (renderedEnd < total) {
    const truncatedByBudget = renderedEnd < end;
    parts.push(
      "",
      truncatedByBudget
        ? `【输出截断】本次输出已达长度上限，建议缩小 limit 或分段读取。从 offset=${renderedEnd + 1} 继续。`
        : `【续读提示】文件还有 ${total - renderedEnd} 行，可用 offset=${renderedEnd + 1} 继续读取。`
    );
  }

  rememberReadState(target, { mtimeMs: stat.mtimeMs, size: stat.size, offset, limit });
  logger.info("local-fs", "read_file", {
    path: target,
    offset,
    end: renderedEnd,
    totalLines: total,
    encoding,
    bytes: stat.size,
    durationMs: Date.now() - started,
  });

  return parts.join("\n");
}