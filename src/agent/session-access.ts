/**
 * 会话归属校验
 *
 * 规则（与 history.ts 的删除/改名权限保持一致）：
 * - 未登录（ownerId = local-default）：单机模式，不做隔离，直接放行；
 * - 会话不存在：放行（聊天会在写入时创建会话，属于"新会话"场景）；
 * - 会话属于匿名默认租户 local-default：放行（登录态切换后产生的孤儿会话仍可访问）；
 * - 其余情况必须 ownerId 完全一致。
 */

import { getSession } from "../db/conversation-store.js";

export const DEFAULT_OWNER_ID = "local-default";

export async function ownsSession(sessionId: string, ownerId: string): Promise<boolean> {
  if (!ownerId || ownerId === DEFAULT_OWNER_ID) return true;
  const session = await getSession(sessionId);
  if (!session) return true;
  if (session.ownerId === DEFAULT_OWNER_ID) return true;
  return session.ownerId === ownerId;
}

/** 严格版：会话必须存在且属于该 owner（用于删除一类不可逆操作） */
export async function strictlyOwnsSession(sessionId: string, ownerId: string): Promise<boolean> {
  const session = await getSession(sessionId);
  if (!session) return false;
  if (session.ownerId === DEFAULT_OWNER_ID) return true;
  return session.ownerId === ownerId;
}