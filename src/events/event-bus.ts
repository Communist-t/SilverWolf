/**
 * 事件总线 —— 服务端向所有在线前端推送事件（SSE 通道）
 *
 * 用途：
 *  - 主动提醒到期（reminder）
 *  - 主动问候（greeting）
 *  - 未来 App 同样通过本总线接收推送
 *
 * 设计：
 *  - 单个进程内广播（本服务为单实例部署，足够）
 *  - 每个 SSE 连接注册一个 writer，断开时自动注销
 */

import { streamSSE } from "hono/streaming";
import { logger } from "../logger.js";

export type PushEvent =
  | { type: "reminder"; reminder: ReminderPayload }
  | { type: "greeting"; content: string }
  | { type: "ping"; ts: number };

export interface ReminderPayload {
  id: string;
  ownerId: string;
  title: string;
  message: string;
  remindAt: string;
}

type SseWriter = (event: PushEvent) => Promise<void>;

/** 在线连接集合：ownerId -> writers */
const clients = new Map<string, Set<SseWriter>>();

/**
 * 注册一个 SSE 连接。
 * 在 streamSSE 回调内调用；当底层流关闭或客户端断开时返回的清理函数被调用。
 */
export function registerClient(
  ownerId: string,
  stream: Parameters<Parameters<typeof streamSSE>[1]>[0]
): { cleanup: () => void } {
  const writer: SseWriter = async (event) => {
    await stream.writeSSE({
      event: event.type,
      data: JSON.stringify(event),
    });
  };

  if (!clients.has(ownerId)) clients.set(ownerId, new Set());
  clients.get(ownerId)!.add(writer);

  logger.debug("event-bus", "client registered", { ownerId, online: clients.get(ownerId)!.size });

  return {
    cleanup: () => {
      const set = clients.get(ownerId);
      if (set) {
        set.delete(writer);
        if (set.size === 0) clients.delete(ownerId);
      }
      logger.debug("event-bus", "client unregistered", { ownerId });
    },
  };
}

/**
 * 向指定 owner 的所有在线连接推送事件。
 * @returns 送达的连接数
 */
export async function pushToOwner(ownerId: string, event: PushEvent): Promise<number> {
  const set = clients.get(ownerId);
  if (!set || set.size === 0) return 0;

  let delivered = 0;
  const failures: SseWriter[] = [];
  for (const writer of set) {
    try {
      await writer(event);
      delivered += 1;
    } catch {
      failures.push(writer); // 连接已断开，稍后由 cleanup 移除
    }
  }
  for (const f of failures) set.delete(f);
  return delivered;
}

/**
 * 向所有在线连接广播（当前仅用于调试/运维事件）
 */
export async function broadcast(event: PushEvent): Promise<number> {
  let total = 0;
  for (const ownerId of clients.keys()) {
    total += await pushToOwner(ownerId, event);
  }
  return total;
}

/** 当前在线连接数统计（health 端点用） */
export function getEventBusStats(): { onlineClients: number } {
  let online = 0;
  for (const set of clients.values()) online += set.size;
  return { onlineClients: online };
}
