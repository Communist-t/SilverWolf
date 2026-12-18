/**
 * 提醒存储层 —— reminders 表的 CRUD
 *
 * 时间全部以 ISO 8601 文本存储（与 sessions/messages 一致）。
 * repeat: none / daily / weekly —— 调度器在到期触发后按周期推进 remind_at。
 */

import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { logger } from "../logger.js";

export type ReminderRepeat = "none" | "daily" | "weekly";
export type ReminderStatus = "pending" | "fired" | "cancelled";

export interface Reminder {
  id: string;
  ownerId: string;
  title: string;
  message: string;
  remindAt: string;
  repeat: ReminderRepeat;
  status: ReminderStatus;
  createdAt: string;
  updatedAt: string;
}

interface ReminderRow {
  id: string;
  owner_id: string;
  title: string;
  message: string;
  remind_at: string;
  repeat: ReminderRepeat;
  status: ReminderStatus;
  created_at: string;
  updated_at: string;
}

export interface CreateReminderInput {
  ownerId: string;
  title: string;
  message: string;
  remindAt: string; // ISO 8601
  repeat?: ReminderRepeat;
}

const MAX_TITLE_LENGTH = 80;
const MAX_MESSAGE_LENGTH = 500;

function rowToReminder(r: ReminderRow): Reminder {
  return {
    id: r.id,
    ownerId: r.owner_id,
    title: r.title,
    message: r.message,
    remindAt: r.remind_at,
    repeat: r.repeat,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function validateReminderInput(input: CreateReminderInput): { error?: string } {
  if (!input.title || input.title.trim().length === 0) return { error: "提醒标题不能为空" };
  if (input.title.length > MAX_TITLE_LENGTH) return { error: `提醒标题最长 ${MAX_TITLE_LENGTH} 字` };
  if (!input.message || input.message.trim().length === 0) return { error: "提醒内容不能为空" };
  if (input.message.length > MAX_MESSAGE_LENGTH) return { error: `提醒内容最长 ${MAX_MESSAGE_LENGTH} 字` };

  const t = Date.parse(input.remindAt);
  if (Number.isNaN(t)) return { error: "提醒时间格式无效" };
  if (input.repeat && !["none", "daily", "weekly"].includes(input.repeat)) {
    return { error: "repeat 仅支持 none/daily/weekly" };
  }
  return {};
}

/** 创建提醒 */
export async function createReminder(input: CreateReminderInput): Promise<Reminder> {
  const now = new Date().toISOString();
  const row = {
    id: randomUUID(),
    owner_id: input.ownerId,
    title: input.title.trim(),
    message: input.message.trim(),
    remind_at: new Date(Date.parse(input.remindAt)).toISOString(),
    repeat: input.repeat ?? "none",
    status: "pending" as ReminderStatus,
    created_at: now,
    updated_at: now,
  };
  const { rows } = await pool.query<ReminderRow>(
    `INSERT INTO reminders (id, owner_id, title, message, remind_at, repeat, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [row.id, row.owner_id, row.title, row.message, row.remind_at, row.repeat, row.status, row.created_at, row.updated_at]
  );
  return rowToReminder(rows[0]);
}

/** 列出某 owner 的提醒（默认只含待触发与已触发，可按 status 过滤） */
export async function listReminders(
  ownerId: string,
  options: { status?: ReminderStatus; limit?: number } = {}
): Promise<Reminder[]> {
  const limit = Math.min(options.limit ?? 100, 200);
  const params: unknown[] = [ownerId];
  let sql = `SELECT * FROM reminders WHERE owner_id = $1`;
  if (options.status) {
    params.push(options.status);
    sql += ` AND status = $${params.length}`;
  }
  sql += ` ORDER BY remind_at ASC LIMIT $${params.length + 1}`;
  params.push(limit);
  const { rows } = await pool.query<ReminderRow>(sql, params);
  return rows.map(rowToReminder);
}

/** 获取单个提醒（校验 owner） */
export async function getReminder(ownerId: string, id: string): Promise<Reminder | null> {
  const { rows } = await pool.query<ReminderRow>(
    `SELECT * FROM reminders WHERE id = $1 AND owner_id = $2`,
    [id, ownerId]
  );
  return rows[0] ? rowToReminder(rows[0]) : null;
}

/** 取消提醒（软删除） */
export async function cancelReminder(ownerId: string, id: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE reminders SET status = 'cancelled', updated_at = $3
     WHERE id = $1 AND owner_id = $2 AND status = 'pending'`,
    [id, ownerId, new Date().toISOString()]
  );
  return (rowCount ?? 0) > 0;
}

/** 标记为已触发（调度器用，同时按周期推进 remind_at） */
export async function markFiredAndAdvance(id: string): Promise<Reminder | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<ReminderRow>(
      `SELECT * FROM reminders WHERE id = $1 AND status = 'pending' FOR UPDATE`,
      [id]
    );
    if (rows.length === 0) {
      await client.query("COMMIT");
      return null;
    }
    const r = rows[0];
    const now = new Date();
    let nextAt: string | null = null;
    if (r.repeat === "daily") {
      const d = new Date(Date.parse(r.remind_at));
      d.setDate(d.getDate() + 1);
      nextAt = d.toISOString();
    } else if (r.repeat === "weekly") {
      const d = new Date(Date.parse(r.remind_at));
      d.setDate(d.getDate() + 7);
      nextAt = d.toISOString();
    }

    if (nextAt) {
      // 周期提醒：推进时间并保持 pending
      await client.query(
        `UPDATE reminders SET remind_at = $2, updated_at = $3 WHERE id = $1`,
        [id, nextAt, now.toISOString()]
      );
      const after = { ...r, remind_at: nextAt, updated_at: now.toISOString() };
      await client.query("COMMIT");
      return rowToReminder(after);
    } else {
      await client.query(
        `UPDATE reminders SET status = 'fired', updated_at = $2 WHERE id = $1`,
        [id, now.toISOString()]
      );
      const after = { ...r, status: "fired" as ReminderStatus, updated_at: now.toISOString() };
      await client.query("COMMIT");
      return rowToReminder(after);
    }
  } catch (err) {
    await client.query("ROLLBACK");
    logger.error("reminders", "markFiredAndAdvance failed", {
      id,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  } finally {
    client.release();
  }
}

/** 查询所有到期且 pending 的提醒（调度器轮询用） */
export async function listDueReminders(nowIso: string): Promise<Reminder[]> {
  const { rows } = await pool.query<ReminderRow>(
    `SELECT * FROM reminders WHERE status = 'pending' AND remind_at <= $1 ORDER BY remind_at ASC`,
    [nowIso]
  );
  return rows.map(rowToReminder);
}
