/**
 * 提醒调度器 —— 周期性扫描到期提醒并推送给在线前端
 *
 * 实现：
 *  - 每 30 秒轮询一次 reminders 表（pending 且 remind_at <= now）
 *  - 命中后逐条推进状态（单次/周期），并向该 owner 的在线 SSE 连接推送 reminder 事件
 *  - 周期提醒（daily/weekly）触发后自动推进 remind_at 并保持 pending
 *  - 主动关怀：复用 proactive-service，基于用户档案现场生成消息（不再念硬编码文案）
 *
 * 关闭语义：
 *  - stopScheduler() 会 abort 在途的主动消息生成（LLM 请求），
 *    被中断的那条不会写入 outbox、也不占用当日额度；
 *  - 已写入 outbox 但未投递的消息保持 pending，重启后由补发器重投。
 *
 * 注意：本服务为单实例部署；多实例部署时需改用分布式锁，当前不做。
 */

import { logger } from "../logger.js";
import { pushToOwner } from "../events/event-bus.js";
import { listDueReminders, markFiredAndAdvance } from "./reminder-store.js";
import { scanProactiveCandidates } from "../channels/proactive-service.js";
import { config } from "../config.js";

const SCAN_INTERVAL_MS = 30_000;

let timer: ReturnType<typeof setInterval> | null = null;
let proactiveScanning = false;
let abortController: AbortController | null = null;

/** 单次扫描：到期提醒 */
export async function scanDueReminders(): Promise<number> {
  try {
    const now = new Date().toISOString();
    const due = await listDueReminders(now);
    let fired = 0;

    for (const r of due) {
      const advanced = await markFiredAndAdvance(r.id);
      if (!advanced) continue;
      fired += 1;

      const delivered = await pushToOwner(r.ownerId, {
        type: "reminder",
        reminder: {
          id: advanced.id,
          ownerId: advanced.ownerId,
          title: advanced.title,
          message: advanced.message,
          remindAt: advanced.remindAt,
        },
      });

      logger.info("reminder-scheduler", "reminder fired", {
        reminderId: advanced.id,
        ownerId: advanced.ownerId,
        repeat: advanced.repeat,
        deliveredClients: delivered,
        nextAt: advanced.remindAt,
      });
    }

    // 周期提醒触发后 remind_at 已被推进，后续轮询自然命中；无额外处理。
    return fired;
  } catch (err) {
    logger.error("reminder-scheduler", "scan failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/** 主动关怀扫描（频控 / 静默时段 / 最小间隔由 proactive-service 把关） */
async function scanProactive(): Promise<void> {
  if (!config.proactive.enabled) return;
  if (proactiveScanning) {
    logger.debug("reminder-scheduler", "proactive scan still running, skipped");
    return;
  }
  proactiveScanning = true;
  try {
    const sent = await scanProactiveCandidates(abortController?.signal);
    if (sent > 0) logger.info("reminder-scheduler", "proactive scan", { sent });
  } catch (err) {
    logger.error("reminder-scheduler", "proactive scan failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    proactiveScanning = false;
  }
}

/** 启动调度器 */
export function startScheduler(): void {
  if (timer) return;
  abortController = new AbortController();
  timer = setInterval(() => {
    void Promise.all([scanDueReminders(), scanProactive()]);
  }, SCAN_INTERVAL_MS);
  timer.unref?.();
  // 启动后立即跑一次，避免等待首个周期
  void Promise.all([scanDueReminders(), scanProactive()]);
  logger.info("reminder-scheduler", "scheduler started", { intervalMs: SCAN_INTERVAL_MS });
}

/** 停止调度器（服务关闭时调用）：先中止在途生成，再清定时器 */
export function stopScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
}

/** 导出类型供路由使用 */
export type { Reminder } from "./reminder-store.js";
