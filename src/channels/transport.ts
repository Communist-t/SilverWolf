/**
 * Transport 出口层 —— 统一的出站消息投递接口
 *
 * 现有网页通道走 SSE 事件总线（event-bus）；微信 / QQ 适配器落地后，
 * 各自实现本接口并注册进来。Agent 侧只调 `deliver()`，不关心具体通道。
 *
 * 约定：
 *  - 投递失败不抛出到 Agent 主流程：消息先落 outbox，由重连/补发任务兜底；
 *  - 每次适配器投递都有超时上限（CHANNEL_DELIVER_TIMEOUT_MS），
 *    适配器 promise 卡死时按失败处理，不阻塞调用方与补发循环；
 *  - 适配器的 isOnline() 抛错视为离线，不影响其他适配器。
 */

import type { OutboundMessage, ChannelCapabilities, ChannelKind } from "./types.js";
import { pushToOwner } from "../events/event-bus.js";
import { logger } from "../logger.js";
import { config } from "../config.js";

/** 通道适配器出口接口 */
export interface Transport {
  /** 通道标识 */
  readonly kind: ChannelKind;
  /** 能力声明 */
  readonly capabilities: ChannelCapabilities;
  /**
   * 投递一条出站消息。
   * @returns true=已送达；false=通道不可用或投递失败（调用方应保留在 outbox）
   */
  deliver(message: OutboundMessage): Promise<boolean>;
  /** 适配器健康状态（在线 / 离线） */
  isOnline(): boolean;
}

/** 已注册的出口适配器：kind -> transports */
const transports = new Map<ChannelKind, Transport[]>();

/** 带超时的任务包装：超时或异常返回 ok=false，不抛错 */
async function runWithTimeout<T>(
  task: Promise<T>,
  timeoutMs: number
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error?: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    // 不 unref：超时窗口是本次投递的必要等待，finally 会清理，不能让事件循环提前退出
    timer = setTimeout(() => reject(new Error("deliver timeout")), timeoutMs);
  });
  try {
    const value = await Promise.race([task, timeoutPromise]);
    return { ok: true, value };
  } catch (error) {
    const timedOut = error instanceof Error && error.message === "deliver timeout";
    return { ok: false, timedOut, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** isOnline 抛错时按离线处理，避免单个坏适配器影响整条通道 */
function safeIsOnline(transport: Transport): boolean {
  try {
    return transport.isOnline();
  } catch (err) {
    logger.warn("transport", "isOnline threw", {
      kind: transport.kind,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** 注册一个通道适配器 */
export function registerTransport(transport: Transport): void {
  const list = transports.get(transport.kind) ?? [];
  list.push(transport);
  transports.set(transport.kind, list);
  logger.info("transport", "registered", {
    kind: transport.kind,
    online: safeIsOnline(transport),
    capabilities: transport.capabilities,
  });
}

/** 注销某通道全部适配器（适配器断线/重启时调用） */
export function unregisterChannel(kind: ChannelKind): void {
  transports.delete(kind);
}

/** 获取某通道在线的适配器列表 */
export function listTransports(kind: ChannelKind): Transport[] {
  return (transports.get(kind) ?? []).filter((t) => safeIsOnline(t));
}

/** 全部已注册通道（健康检查用） */
export function transportStats(): Array<{ kind: ChannelKind; online: number; total: number }> {
  return [...transports.entries()].map(([kind, list]) => ({
    kind,
    online: list.filter((t) => safeIsOnline(t)).length,
    total: list.length,
  }));
}

/** 投递一个已注册适配器；超时/异常都按失败计 */
async function deliverViaAdapter(adapter: Transport, message: OutboundMessage): Promise<boolean> {
  const result = await runWithTimeout(
    Promise.resolve().then(() => adapter.deliver(message)),
    config.channels.deliverTimeoutMs
  );
  if (result.ok) return Boolean(result.value);
  logger.warn("transport", "adapter deliver failed", {
    kind: message.channel,
    receiverId: message.receiverId,
    outboxSource: message.source,
    error: result.timedOut
      ? `timeout after ${config.channels.deliverTimeoutMs}ms`
      : result.error instanceof Error
        ? result.error.message
        : String(result.error),
  });
  return false;
}

/**
 * 投递出站消息：优先走对应通道适配器；通道未接入时回退网页 SSE。
 * @returns 送达的适配器数量（0 表示无在线通道，消息应留在 outbox 待补发）
 */
export async function deliver(message: OutboundMessage): Promise<number> {
  const adapters = listTransports(message.channel);

  if (adapters.length > 0) {
    let delivered = 0;
    for (const adapter of adapters) {
      if (await deliverViaAdapter(adapter, message)) delivered += 1;
    }
    return delivered;
  }

  // 通道适配器未接入（如微信/QQ 尚未落地）：回退到现有网页 SSE 推送
  if (message.channel === "web" || message.channel === "wechat" || message.channel === "qq") {
    const fallbackEvent =
      message.source === "reminder"
        ? ({
            type: "reminder",
            reminder: {
              id: "",
              ownerId: message.ownerId,
              title: message.text.slice(0, 40),
              message: message.text,
              remindAt: new Date().toISOString(),
            },
          } as const)
        : ({ type: "greeting", content: message.text } as const);
    const delivered = await pushToOwner(message.ownerId, fallbackEvent);
    if (delivered > 0) {
      logger.debug("transport", "delivered via web SSE fallback", {
        ownerId: message.ownerId,
        source: message.source,
      });
    }
    return delivered;
  }

  return 0;
}
