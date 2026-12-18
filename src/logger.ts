import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const configuredLevel = (process.env.LOG_LEVEL ?? "info").toLowerCase();
const activeLevel: LogLevel =
  configuredLevel === "debug" ||
  configuredLevel === "info" ||
  configuredLevel === "warn" ||
  configuredLevel === "error"
    ? configuredLevel
    : "info";

function shouldLog(level: LogLevel): boolean {
  return LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[activeLevel];
}

// ── 文件 sink 配置（每次写入时读取，便于测试和运行时调整）──────────

function readInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.floor(value), min), max);
}

function fileLoggingEnabled(): boolean {
  return (process.env.LOG_FILE_ENABLED ?? "true").trim().toLowerCase() !== "false";
}

function logDirectory(): string {
  const configured = process.env.LOG_DIR?.trim();
  return resolve(configured && configured.length > 0 ? configured : join(process.cwd(), "logs"));
}

function maxFileBytes(): number {
  // 下限 128 字节，便于测试轮转；生产默认 20 MB
  return readInt("LOG_MAX_FILE_BYTES", 20 * 1024 * 1024, 128, 1024 * 1024 * 1024);
}

function retentionDays(): number {
  return readInt("LOG_RETENTION_DAYS", 14, 0, 3650);
}

function dateStamp(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// ── 脱敏 ─────────────────────────────────────────────────────

const REDACTED = "[REDACTED]";
const SENSITIVE_KEY =
  /^(authorization|proxy-authorization|api[-_]?key|.*[-_]api[-_]?key|token|.*[-_]token|secret|.*[-_]secret|password|passwd|cookie|set-cookie|phone|mobile|email)$/i;
const INLINE_SECRET = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._~+/-]{12,}|Basic\s+[A-Za-z0-9+/=]{12,})/g;
const MAX_STRING = 600;
const MAX_DEPTH = 5;

function sanitizeString(value: string): string {
  const masked = value.replace(INLINE_SECRET, REDACTED);
  return masked.length > MAX_STRING ? `${masked.slice(0, MAX_STRING)}…(${masked.length} chars)` : masked;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "function") return "[Function]";
  if (typeof value === "symbol") return value.toString();
  if (depth >= MAX_DEPTH) return "[MaxDepth]";

  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
      code: (value as NodeJS.ErrnoException).code,
    };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 20).map((item) => sanitize(item, depth + 1));
    if (value.length > 20) items.push(`…(${value.length} items)`);
    return items;
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    let count = 0;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 30) {
        result["…"] = "too many fields";
        break;
      }
      count += 1;
      result[key] = SENSITIVE_KEY.test(key) ? REDACTED : sanitize(item, depth + 1);
    }
    return result;
  }
  return String(value);
}

function formatMeta(meta?: Record<string, unknown>): string {
  if (!meta || Object.keys(meta).length === 0) return "";
  try {
    return ` ${JSON.stringify(sanitize(meta))}`;
  } catch {
    return "";
  }
}

// ── 文件写入与轮转 ───────────────────────────────────────────

const sizeCache = new Map<string, number>();
let lastCleanupDate = "";
let lastSinkErrorAt = 0;

function cachedSize(path: string): number {
  const cached = sizeCache.get(path);
  if (cached !== undefined) return cached;
  try {
    const size = existsSync(path) ? statSync(path).size : 0;
    sizeCache.set(path, size);
    return size;
  } catch {
    return 0;
  }
}

const LOG_FILE_PATTERN = /^(app|audit)-\d{4}-\d{2}-\d{2}(\.\d+)?\.(log|jsonl)$/;

function cleanupOldLogs(directory: string): void {
  const today = dateStamp();
  if (lastCleanupDate === today) return;
  const days = retentionDays();
  if (days > 0) {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    let entries: string[] = [];
    try {
      entries = readdirSync(directory);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!LOG_FILE_PATTERN.test(entry)) continue;
      const path = join(directory, entry);
      try {
        if (statSync(path).mtimeMs < cutoff) {
          unlinkSync(path);
          sizeCache.delete(path);
        }
      } catch {
        // 单个文件清理失败不影响写入
      }
    }
  }
  // 跨天时清掉已不存在的大小缓存，避免无限增长
  for (const key of sizeCache.keys()) {
    if (!existsSync(key)) sizeCache.delete(key);
  }
  lastCleanupDate = today;
}

function appendWithRotation(directory: string, prefix: "app" | "audit", extension: string, line: string): void {
  const date = dateStamp();
  const bytes = Buffer.byteLength(line, "utf8") + 1;
  const limit = maxFileBytes();
  for (let index = 0; index < 100; index += 1) {
    const name = index === 0
      ? `${prefix}-${date}${extension}`
      : `${prefix}-${date}.${index}${extension}`;
    const path = join(directory, name);
    const size = cachedSize(path);
    if (size > 0 && size + bytes > limit) continue;
    appendFileSync(path, `${line}\n`, "utf8");
    sizeCache.set(path, size + bytes);
    return;
  }
  throw new Error(`日志轮转失败：${prefix}-${date} 已占用 100 个文件`);
}

function writeToFile(fileName: "app" | "audit", line: string): void {
  if (!fileLoggingEnabled()) return;
  try {
    const directory = logDirectory();
    mkdirSync(directory, { recursive: true });
    cleanupOldLogs(directory);
    appendWithRotation(directory, fileName, fileName === "app" ? ".log" : ".jsonl", line);
  } catch (error) {
    // 日志落盘失败不能拖垮业务；限流提示到控制台
    const now = Date.now();
    if (now - lastSinkErrorAt > 60_000) {
      lastSinkErrorAt = now;
      console.error(
        `${new Date().toISOString()} ERROR [logger] file sink failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

function write(level: LogLevel, scope: string, message: string, meta?: Record<string, unknown>): void {
  if (!shouldLog(level)) return;

  const line = `${new Date().toISOString()} ${level.toUpperCase()} [${scope}] ${message}${formatMeta(meta)}`;
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
  writeToFile("app", line);
}

/**
 * 结构化动作审计：每条动作一行 JSON，独立落盘，不受 LOG_LEVEL 影响。
 * 用于回答“程序做过什么”，而不是只看错误。
 */
function auditAction(scope: string, action: string, meta?: Record<string, unknown>): void {
  let payload: string;
  try {
    payload = JSON.stringify({
      ts: new Date().toISOString(),
      scope,
      action,
      ...(meta ? { meta: sanitize(meta) } : {}),
    });
  } catch {
    payload = JSON.stringify({ ts: new Date().toISOString(), scope, action, meta: { error: "unserializable" } });
  }
  writeToFile("audit", payload);
}

export function describeLogSink(): {
  enabled: boolean;
  directory: string;
  maxFileBytes: number;
  retentionDays: number;
  level: LogLevel;
} {
  return {
    enabled: fileLoggingEnabled(),
    directory: logDirectory(),
    maxFileBytes: maxFileBytes(),
    retentionDays: retentionDays(),
    level: activeLevel,
  };
}

export const logger = {
  debug: (scope: string, message: string, meta?: Record<string, unknown>) =>
    write("debug", scope, message, meta),
  info: (scope: string, message: string, meta?: Record<string, unknown>) =>
    write("info", scope, message, meta),
  warn: (scope: string, message: string, meta?: Record<string, unknown>) =>
    write("warn", scope, message, meta),
  error: (scope: string, message: string, meta?: Record<string, unknown>) =>
    write("error", scope, message, meta),
  audit: (scope: string, action: string, meta?: Record<string, unknown>) =>
    auditAction(scope, action, meta),
};
