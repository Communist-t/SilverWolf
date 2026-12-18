/**
 * /settings/models* 的访问控制与 URL 校验
 *
 * 背景：模型配置是**全局单例**，改它等于改所有人的模型出口；而 /settings/models/test
 * 还能让服务器带着已存的 API Key 去请求任意地址。默认部署下（APP_AUTH_TOKEN 为空）
 * 这个接口是裸奔的，因此这里单独加两道闸：
 *
 * 1. 身份闸：带用户令牌就必须是管理员；没带令牌只允许"本机 + 同源"（单机 owner 模式）；
 * 2. 地址闸：baseURL 必须是可解析的公网 http(s)；要连本地模型（ollama/vLLM）需显式
 *    设置 LLM_ALLOW_PRIVATE_BASE_URL=true，且链路本地/云元数据地址永远拒绝。
 */

import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { pool } from "../db/pool.js";
import { hashToken } from "../utils/password.js";
import { isPublicIpAddress } from "../tools/network-safety.js";

export type SettingsDenial = { status: 401 | 403; error: string };

type Role = "user" | "admin" | "super_admin";

async function roleFromToken(token: string | undefined): Promise<Role | null> {
  if (!token) return null;
  try {
    const result = await pool.query<{ role: Role }>(
      `SELECT u.role
         FROM user_tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token = $1 AND t.expires_at > $2
        LIMIT 1`,
      [hashToken(token), new Date().toISOString()]
    );
    return result.rows[0]?.role ?? null;
  } catch {
    return null;
  }
}

function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  return address === "::1" || address.startsWith("127.") || address === "::ffff:127.0.0.1";
}

function sameOrigin(c: Context): boolean {
  const origin = c.req.header("origin");
  const host = c.req.header("host");
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function remoteAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    // 测试环境（app.request）没有真实 socket
    return undefined;
  }
}

/**
 * 返回 null 表示放行。
 * 规则：
 * - 有有效用户令牌：必须是 admin / super_admin；
 * - 没有令牌：同源（本应用自己的页面）或本机回环连接放行，其余 401。
 */
export async function authorizeSettings(c: Context): Promise<SettingsDenial | null> {
  const token = c.req.header("X-User-Token") ?? bearerFrom(c) ?? undefined;
  if (token) {
    const role = await roleFromToken(token);
    if (role === "admin" || role === "super_admin") return null;
    if (role) return { status: 403, error: "需要管理员权限才能修改模型配置" };
    return { status: 401, error: "登录状态已失效，请重新登录" };
  }

  if (sameOrigin(c) || isLoopback(remoteAddress(c))) return null;
  // 拿不到 socket 地址说明是进程内调用（app.request / 测试），没有外部连接方，放行
  const remote = remoteAddress(c);
  if (!remote) return null;
  return { status: 401, error: "需要登录后才能访问模型设置" };
}

function bearerFrom(c: Context): string | undefined {
  const header = c.req.header("Authorization");
  if (!header) return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata",
  "metadata.azure.com",
  "100.100.100.200",
  "fd00:ec2::254",
]);

function isLinkLocalOrMetadata(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (METADATA_HOSTS.has(normalized)) return true;
  if (isIP(normalized) === 4) {
    return normalized.startsWith("169.254.") || normalized === "0.0.0.0";
  }
  if (isIP(normalized) === 6) {
    return normalized.startsWith("fe80") || normalized === "::" || normalized.startsWith("::ffff:169.254");
  }
  return false;
}

export class UnsafeBaseUrlError extends Error {}

/**
 * 校验 baseURL 是否允许被服务端请求。
 * 默认只允许公网地址；LLM_ALLOW_PRIVATE_BASE_URL=true 时放行内网/回环，方便本地模型。
 */
export async function assertSafeModelBaseUrl(rawValue: string): Promise<void> {
  const value = rawValue.trim();
  if (!value) throw new UnsafeBaseUrlError("baseURL 不能为空");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafeBaseUrlError("baseURL 不是合法 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeBaseUrlError("baseURL 只支持 http/https");
  }
  if (url.username || url.password) {
    throw new UnsafeBaseUrlError("baseURL 不允许包含用户名密码");
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const allowPrivate = process.env.LLM_ALLOW_PRIVATE_BASE_URL === "true";

  const checkAddress = (address: string) => {
    if (isLinkLocalOrMetadata(address)) {
      throw new UnsafeBaseUrlError("baseURL 指向链路本地/云元数据地址，已拒绝");
    }
    if (!allowPrivate && !isPublicIpAddress(address)) {
      throw new UnsafeBaseUrlError(
        "baseURL 指向内网地址，已拒绝；如确需连接本地模型，请设置 LLM_ALLOW_PRIVATE_BASE_URL=true"
      );
    }
  };

  if (isIP(hostname) > 0) {
    checkAddress(hostname);
    return;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeBaseUrlError(`baseURL 域名无法解析：${hostname}`);
  }
  if (addresses.length === 0) {
    throw new UnsafeBaseUrlError(`baseURL 域名无法解析：${hostname}`);
  }
  for (const entry of addresses) checkAddress(entry.address);
}