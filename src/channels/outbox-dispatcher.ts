/**
 * Outbox 补发调度器 —— 周期性重投离线箱里的 pending 消息
 *
 * 背景：通道（网页 SSE / 微信 / QQ）可能暂时离线，消息落 outbox 后不丢；
 * 本调度器每隔一段时间扫描 pending 记录，经 Transport 重新投递，成功置 delivered。
 *
 * 稳定性约定：
 *  - 单条消息的失败（含超时、DB 写失败）不会中断整批；
 *  - 同一时刻只允许一批在跑，防止上一次未结束就叠加下一批；
 *  - 适配器投递超时由 transport.deliver 统一兜底。
 */

import { listPending, markDelivered, markFailed } from "./outbox-store.js";
import { deliver } from "./transport.js";
import { logger } from "../logger.js";

const SCAN_INTERVAL_MS = 60_000;
let timer: ReturnType<typeof setInterval> | null = null;
let batchRunning = false;

export interface DispatchResult {
  delivered: number;
  failed: number;
  /** 上一批还在跑而跳过本轮 */
  skipped: boolean;
}

/** 单次扫描：重投一批待发消息 */
export async function dispatchPendingBatch(limit = 50): Promise<DispatchResult> {
  if (batchRunning) {
    logger.debug("outbox-dispatcher", "previous batch still running, skipped");
    return { delivered: 0, failed: 0, skipped: true };
  }
  batchRunning = true;

  let delivered = 0;
  let failed = 0;
  let scanned = 0;

  try {
    const pending = await listPending(limit);
    scanned = pending.length;

    for (const item of pending) {
      try {
        const ok = await deliver({
          channel: item.channel,
          receiverId: item.receiverId,
          ownerId: item.ownerId,
          sessionId: item.sessionId,
          source: item.source,
          text: item.text,
          withVoice: item.withVoice,
          voice: item.voice,
        });

        if (ok > 0) {
          await markDelivered(item.id);
          delivered += 1;
          logger.audit("outbox", "outbox.delivered", {
            outboxId: item.id,
            channel: item.channel,
            source: item.source,
            textChars: item.text.length,
          });
        } else {
          await markFailed(item.id, "no online transport");
          failed += 1;
          logger.audit("outbox", "outbox.failed", {
            outboxId: item.id,
            channel: item.channel,
            reason: "no online transport",
          });
        }
      } catch (err) {
        // 单条异常（含状态写失败）不中断整批；尽力补记一次失败
        failed += 1;
        logger.error("outbox-dispatcher", "message dispatch failed", {
          outboxId: item.id,
          channel: item.channel,
          ownerId: item.ownerId,
          source: item.source,
          error: err instanceof Error ? err.message : String(err),
        });
        try {
          await markFailed(item.id, err instanceof Error ? err.message : String(err));
        } catch (markErr) {
          logger.error("outbox-dispatcher", "mark failed also threw", {
            outboxId: item.id,
            error: markErr instanceof Error ? markErr.message : String(markErr),
          });
        }
      }
    }
  } finally {
    batchRunning = false;
  }

  if (delivered > 0 || failed > 0) {
    logger.info("outbox-dispatcher", "batch dispatched", { delivered, failed, scanned });
  }
  return { delivered, failed, skipped: false };
}

/** 启动补发调度器 */
export function startOutboxDispatcher(): void {
  if (timer) return;
  timer = setInterval(() => {
    void dispatchPendingBatch().catch((err) =>
      logger.error("outbox-dispatcher", "scan failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }, SCAN_INTERVAL_MS);
  timer.unref?.();
  void dispatchPendingBatch().catch(() => undefined);
  logger.info("outbox-dispatcher", "started", { intervalMs: SCAN_INTERVAL_MS });
}

/** 停止补发调度器 */
export function stopOutboxDispatcher(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
