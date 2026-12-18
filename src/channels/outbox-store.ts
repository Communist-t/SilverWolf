/**
 * 出站消息离线箱 —— outbox_messages 表
 *
 * 流程：
 *  1. Agent 产生出站消息 → savePending() 落库（pending）；
 *  2. Transport 尝试投递，成功标记 delivered，失败累加 attempts 并保留 pending；
 *  3. 补发任务扫描 pending 且未超上限的消息，重新投递；
 *  4. 超过重试上限标记 failed，避免无限重发。
 */

import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import type { ChannelKind, OutboundMessage } from "./types.js";

export type OutboxStatus = "pending" | "delivered" | "failed" | "skipped";

export interface OutboxMessage {
  id: number;
  channel: ChannelKind;
  receiverId: string;
  ownerId: string;
  sessionId: string;
  source: "reply" | "proactive" | "reminder";
  text: string;
  withVoice: boolean;
  voice: string;
  status: OutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

interface OutboxRow {
  id: number;
  channel: string;
  receiver_id: string;
  owner_id: string;
  session_id: string;
  source: string;
  text: string;
  with_voice: number;
  voice: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

const MAX_ATTEMPTS = 5;

function rowToOutbox(row: OutboxRow): OutboxMessage {
  return {
    id: row.id,
    channel: row.channel as ChannelKind,
    receiverId: row.receiver_id,
    ownerId: row.owner_id,
    sessionId: row.session_id,
    source: row.source as OutboxMessage["source"],
    text: row.text,
    withVoice: Boolean(row.with_voice),
    voice: row.voice,
    status: row.status as OutboxStatus,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

/** 落库一条待投递消息，返回记录 id */
export async function savePending(message: OutboundMessage): Promise<number> {
  const now = new Date().toISOString();
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO outbox_messages
       (channel, receiver_id, owner_id, session_id, source, text, with_voice, voice, status, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
     RETURNING id`,
    [
      message.channel,
      message.receiverId,
      message.ownerId,
      message.sessionId ?? "default",
      message.source,
      message.text,
      message.withVoice ? 1 : 0,
      message.voice ?? "",
      now,
    ]
  );
  return rows[0].id;
}

/** 标记投递成功 */
export async function markDelivered(id: number): Promise<void> {
  await pool.query(
    `UPDATE outbox_messages SET status = 'delivered', delivered_at = $2, last_error = NULL WHERE id = $1`,
    [id, new Date().toISOString()]
  );
}

/** 记录一次投递失败；超过上限置为 failed */
export async function markFailed(id: number, error: string): Promise<void> {
  const { rows } = await pool.query<{ attempts: number }>(
    `UPDATE outbox_messages
       SET attempts = attempts + 1, last_error = $2,
           status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END
     WHERE id = $1 RETURNING attempts`,
    [id, error.slice(0, 500), MAX_ATTEMPTS]
  );
  const attempts = rows[0]?.attempts ?? 0;
  logger.warn("outbox", "delivery failed", { id, attempts, error: error.slice(0, 200) });
}

/** 取出待补发的消息（pending 且未超上限），按创建时间升序 */
export async function listPending(limit = 50): Promise<OutboxMessage[]> {
  const { rows } = await pool.query<OutboxRow>(
    `SELECT * FROM outbox_messages
     WHERE status = 'pending' AND attempts < $1
     ORDER BY created_at ASC LIMIT $2`,
    [MAX_ATTEMPTS, limit]
  );
  return rows.map(rowToOutbox);
}

/** 某用户未送达的消息数（健康检查/面板用） */
export async function countPendingByOwner(ownerId: string): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM outbox_messages
     WHERE owner_id = $1 AND status = 'pending'`,
    [ownerId]
  );
  return Number(rows[0]?.count ?? 0);
}

/** 全量出站消息状态汇总（健康检查用，按状态计数） */
export async function outboxStats(): Promise<Record<OutboxStatus, number>> {
  const { rows } = await pool.query<{ status: string; count: string }>(
    `SELECT status, COUNT(*)::text AS count FROM outbox_messages GROUP BY status`
  );
  const stats: Record<OutboxStatus, number> = {
    pending: 0,
    delivered: 0,
    failed: 0,
    skipped: 0,
  };
  for (const row of rows) {
    const key = row.status as OutboxStatus;
    if (key in stats) stats[key] = Number(row.count);
  }
  return stats;
}
