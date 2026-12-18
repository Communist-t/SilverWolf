/**
 * 共享 HTTP 工具函数
 *
 * 从 web-search.ts 提取，供 web-search 和 weather-skill 共用。
 */

import { Agent, fetch, ProxyAgent, type Dispatcher } from "undici";
import { logger } from "../logger.js";
import { config } from "../config.js";

/**
 * 默认只协商 X25519 / P-256 这类常规曲线。
 * Node 22 + OpenSSL 3.5 在 TLS 1.3 下默认附带后量子混合密钥交换（ML-KEM），
 * ClientHello 会明显变大；部分网络中间设备会直接丢弃这类握手，表现为
 * TCP 已连通但 TLS 握手一直挂起，最终报 UND_ERR_CONNECT_TIMEOUT。
 */
const DEFAULT_TLS_ECDH_CURVE = "X25519:P-256";

function resolveEcdhCurve(): string {
  const configured = process.env.OUTBOUND_TLS_ECDH_CURVE?.trim();
  // 允许显式关闭限制（例如设为 "auto"），用于出口网络正常的部署环境
  if (configured?.toLowerCase() === "auto") return "";
  return configured || DEFAULT_TLS_ECDH_CURVE;
}

let cachedDispatcher: { key: string; dispatcher: Dispatcher } | null = null;

/**
 * 复用 dispatcher：既避免每条请求新建连接池，也保证 TLS 曲线配置一致。
 * 配置变化时自动重建，测试里改环境变量不会拿到旧连接。
 */
function getDispatcher(): Dispatcher {
  const proxyURL = process.env.WEB_SEARCH_PROXY_URL || process.env.LLM_PROXY_URL || "";
  const curve = resolveEcdhCurve();
  const key = `${proxyURL}|${curve}`;
  if (cachedDispatcher?.key === key) return cachedDispatcher.dispatcher;

  const tlsOptions = curve ? { ecdhCurve: curve } : {};
  // undici 默认 10s 连接超时，比业务侧 12s 预算更早触发，会把“慢但能连上”的主机误判为故障；
  // 这里放宽到 12s，让请求级 AbortController 统一裁决超时。
  const connectOptions = { ...tlsOptions, timeout: 12_000 };
  const dispatcher: Dispatcher = proxyURL
    ? new ProxyAgent({ uri: proxyURL, requestTls: tlsOptions, connectTimeout: 12_000 })
    : new Agent({ connect: connectOptions });

  cachedDispatcher = { key, dispatcher };
  return dispatcher;
}

/** 错误码可能在 cause 链或多地址 AggregateError 的子项里，递归取第一个可用值。 */
function extractErrorCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== "object" || depth > 4) return undefined;
  const candidate = error as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof candidate.code === "string" && candidate.code) return candidate.code;
  const nested = Array.isArray(candidate.errors) ? candidate.errors : [candidate.cause];
  for (const item of nested) {
    const code = extractErrorCode(item, depth + 1);
    if (code) return code;
  }
  return undefined;
}

function describeNetworkError(error: unknown, url: string, timeoutMs: number, timedOut: boolean): Error {
  const code = extractErrorCode(error);
  const detail = timedOut
    ? `请求超时（${timeoutMs}ms）`
    : `网络请求失败${code ? `（${code}）` : ""}`;
  return new Error(`${detail}：${url}`, { cause: error });
}

/** 审计只记录 method/host/path，不记录查询串，避免把 token、搜索词写进日志。 */
function describeRequestTarget(url: URL | string, method?: string): Record<string, unknown> {
  const verb = (method ?? "GET").toUpperCase();
  try {
    const parsed = typeof url === "string" ? new URL(url) : url;
    return { method: verb, host: parsed.host, path: parsed.pathname };
  } catch {
    return { method: verb, host: "invalid-url" };
  }
}

/** 这些错误是连接层的瞬时故障：同一主机再连一次通常就能成功，值得重试。 */
const RETRYABLE_NETWORK_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
]);

function isIdempotentRequest(method: string | undefined): boolean {
  const verb = (method ?? "GET").toUpperCase();
  return verb === "GET" || verb === "HEAD";
}

export async function fetchWithTimeout(
  url: URL | string,
  timeoutMs: number,
  init: Parameters<typeof fetch>[1] = {}
) {
  const target = typeof url === "string" ? url : url.toString();
  const requestMeta = describeRequestTarget(url, init.method);
  // 只对 GET/HEAD 重试，避免把 POST 之类的写请求执行两次
  const maxAttempts = isIdempotentRequest(init.method) ? 2 : 1;
  let lastFailure: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const startedAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const externalSignal = init.signal;
    const signal = externalSignal
      ? AbortSignal.any([controller.signal, externalSignal])
      : controller.signal;

    logger.audit("http", "http.request", { ...requestMeta, attempt });
    try {
      const response = await fetch(url, {
        ...init,
        dispatcher: getDispatcher(),
        signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          ...init.headers,
        },
      });
      logger.audit("http", "http.response", {
        ...requestMeta,
        attempt,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
      return response;
    } catch (error) {
      // 调用方主动取消时保持原样抛出，由上层区分取消与失败
      if (externalSignal?.aborted) throw error;

      const code = extractErrorCode(error);
      const timedOut = controller.signal.aborted;
      logger.audit("http", "http.failure", {
        ...requestMeta,
        attempt,
        code,
        timedOut,
        durationMs: Date.now() - startedAt,
      });

      const retryable =
        (code !== undefined && RETRYABLE_NETWORK_CODES.has(code)) || timedOut;
      if (retryable && attempt < maxAttempts) {
        logger.warn("http", "transient network failure, retrying once", {
          host: requestMeta.host,
          code,
          timedOut,
          firstAttemptMs: Date.now() - startedAt,
        });
        logger.audit("http", "http.retry", { ...requestMeta, attempt, code, timedOut });
        await new Promise((resolve) => setTimeout(resolve, 250));
        lastFailure = describeNetworkError(error, target, timeoutMs, timedOut);
        continue;
      }

      logger.warn("http", "outbound request failed", {
        host: requestMeta.host,
        path: requestMeta.path,
        code,
        timedOut,
      });
      throw describeNetworkError(error, target, timeoutMs, timedOut);
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastFailure ?? new Error(`网络请求失败：${target}`);
}

export async function withRetry<T>(
  label: string,
  operation: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= config.search.retries; attempt += 1) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (signal?.aborted || attempt === config.search.retries) throw error;
      logger.warn("web-search", "provider retry", {
        provider: label,
        attempt: attempt + 1,
        error: error instanceof Error ? error.message : String(error),
      });
      await new Promise<void>((resolve, reject) => {
        // 信号可能在尝试失败与等待之间就已中止，需立即拒绝
        if (signal?.aborted) {
          reject(signal.reason ?? new Error("aborted"));
          return;
        }
        const timer = setTimeout(resolve, 250 * (attempt + 1));
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason ?? new Error("aborted"));
        }, { once: true });
      });
    }
  }
  throw lastError;
}
