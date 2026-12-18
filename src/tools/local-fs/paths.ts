/**
 * 本地文件读取 —— 路径与权限边界
 *
 * 设计参照 claude-code-deep-dive/09-文件操作工具详解.md 与 13-权限模型与审批流程.md：
 * - 默认只信任显式配置的白名单根目录（最小权限）；
 * - 拒绝 UNC（\\server\share）与 Windows 设备路径，避免凭据泄露 / 阻塞挂起；
 * - realpath 规范化后再做前缀校验，防止符号链接逃逸；
 * - 危险文件与危险目录（.env、密钥、.git、.ssh、node_modules 等）一律拒绝。
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";

/** 本地文件工具的可恢复错误：消息直接回传给模型 */
export class LocalFsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalFsError";
  }
}

/** 危险目录：出现在路径任意一段就拒绝 */
const DENIED_DIRECTORIES = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  "node_modules",
  "$recycle.bin",
  "system volume information",
]);

/** 危险文件：按文件名匹配（大小写不敏感） */
const DENIED_FILE_PATTERNS: RegExp[] = [
  /^\.env(\..*)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^\.gitconfig$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^credentials(\..*)?$/i,
  /^ntuser\.dat$/i,
  /\.(pem|key|p12|pfx|kdbx|jks|keystore)$/i,
];

/** 文本读取的默认上限（与 Claude Code maxSizeBytes 一致） */
const DEFAULT_MAX_READ_BYTES = 256 * 1024;
const DEFAULT_MAX_CALLS_PER_REQUEST = 20;

export interface LocalFsSettings {
  enabled: boolean;
  /** 规范化后的白名单根目录（绝对路径） */
  roots: string[];
  maxReadBytes: number;
  maxCallsPerRequest: number;
}

let cachedSettings: LocalFsSettings | null = null;

function splitRoots(raw: string): string[] {
  return raw
    .split(/[;,]/)
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

/** 规范化根目录：尽量解析真实路径，失败时退回绝对路径 */
function canonicalRoot(input: string): string {
  const absolute = isAbsolute(input) ? normalize(input) : resolve(process.cwd(), input);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function loadSettings(): LocalFsSettings {
  const enabledRaw = (process.env.LOCAL_FS_ENABLED ?? "true").trim().toLowerCase();
  const enabled = !["0", "false", "off", "no"].includes(enabledRaw);

  const configured = splitRoots(process.env.LOCAL_FS_ROOTS ?? "");
  const roots = (configured.length > 0 ? configured : [process.cwd()]).map(canonicalRoot);

  const bytes = Number.parseInt(process.env.LOCAL_FS_MAX_READ_BYTES ?? "", 10);
  const maxReadBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : DEFAULT_MAX_READ_BYTES;

  const calls = Number.parseInt(process.env.LOCAL_FS_MAX_CALLS_PER_REQUEST ?? "", 10);
  const maxCallsPerRequest =
    Number.isFinite(calls) && calls > 0 ? calls : DEFAULT_MAX_CALLS_PER_REQUEST;

  // 去重（Windows 大小写不敏感）
  const seen = new Set<string>();
  const uniqueRoots = roots.filter((root) => {
    const key = compareKey(root);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { enabled, roots: uniqueRoots, maxReadBytes, maxCallsPerRequest };
}

/** 重新读取环境变量（测试与运行时热更新用） */
export function reloadLocalFsSettings(): LocalFsSettings {
  cachedSettings = loadSettings();
  return cachedSettings;
}

export function getLocalFsSettings(): LocalFsSettings {
  return cachedSettings ?? reloadLocalFsSettings();
}

function compareKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** target 是否位于 root 内（含 root 本身） */
export function isPathInside(root: string, target: string): boolean {
  const rootKey = compareKey(root);
  const targetKey = compareKey(target);
  if (targetKey === rootKey) return true;
  const separator = rootKey.endsWith("\\") || rootKey.endsWith("/") ? "" : process.platform === "win32" ? "\\" : "/";
  return targetKey.startsWith(`${rootKey}${separator}`);
}

function isUncPath(value: string): boolean {
  return /^[\\/]{2}/.test(value);
}

function isDevicePath(value: string): boolean {
  return /^[\\/]{2}[.?][\\/]/.test(value) || /^[\\/]{2}\./.test(value);
}

/** 逐级 realpath：路径不存在时，解析最近的已存在祖先再拼回剩余部分 */
export function canonicalizePath(value: string): string {
  let current = value;
  const tail: string[] = [];
  for (let depth = 0; depth < 40; depth += 1) {
    try {
      const real = realpathSync.native(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return value;
      tail.push(basename(current));
      current = parent;
    }
  }
  return value;
}

/** 路径是否命中危险目录 / 危险文件规则 */
export function isDeniedPath(target: string): boolean {
  const normalized = target.replace(/\//g, "\\");
  const segments = normalized.split("\\").filter(Boolean).map((seg) => seg.toLowerCase());
  if (segments.some((seg) => DENIED_DIRECTORIES.has(seg))) return true;
  const name = basename(normalized);
  return DENIED_FILE_PATTERNS.some((pattern) => pattern.test(name));
}

export interface ResolvedLocalPath {
  /** 规范化后的绝对路径 */
  absolute: string;
  /** 命中的白名单根目录 */
  root: string;
  /** 相对于根目录的路径（便于日志与展示） */
  relative: string;
}

/**
 * 把调用方给的路径解析成受控绝对路径。
 *
 * 规则：相对路径基于进程工作目录；解析真实路径后再校验白名单与危险清单。
 */
export function resolveLocalPath(input: string): ResolvedLocalPath {
  const settings = getLocalFsSettings();
  const raw = String(input ?? "").trim();
  if (!raw) {
    throw new LocalFsError("路径不能为空，请提供绝对路径，例如 D:\\docs\\README.md。");
  }
  if (isUncPath(raw)) {
    throw new LocalFsError("拒绝访问网络共享路径（UNC，如 \\\\server\\share），请使用本地绝对路径。");
  }
  if (isDevicePath(raw)) {
    throw new LocalFsError("拒绝访问 Windows 设备路径，请使用普通文件路径。");
  }

  const absoluteInput = isAbsolute(raw) ? normalize(raw) : resolve(process.cwd(), raw);
  const absolute = canonicalizePath(absoluteInput);

  if (isDeniedPath(absolute)) {
    throw new LocalFsError(
      `该路径属于受保护内容（.env / 密钥 / .git / .ssh / node_modules 等），不允许读取：${absolute}`
    );
  }

  const root = settings.roots.find((candidate) => isPathInside(candidate, absolute));
  if (!root) {
    throw new LocalFsError(
      `路径不在允许读取的目录内：${absolute}\n当前允许的根目录：\n${settings.roots.map((r) => `- ${r}`).join("\n")}\n如确需读取，请让管理员把该目录加入 .env 的 LOCAL_FS_ROOTS。`
    );
  }

  const relative = absolute.slice(root.length).replace(/^[\\/]+/, "");
  return { absolute, root, relative };
}

/** 把绝对路径转成相对某个根目录的短路径，用于输出展示 */
export function displayPath(absolute: string, root?: string): string {
  if (root && isPathInside(root, absolute)) {
    const rel = absolute.slice(root.length).replace(/^[\\/]+/, "");
    return rel || ".";
  }
  return absolute;
}