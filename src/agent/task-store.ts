/**
 * 长任务持久化层
 *
 * 一次「长任务」= 一次后台 Agent 运行（可能持续十几分钟、几十轮工具调用）。
 * 任务本身与事件流都落库，因此：
 * - 前端刷新 / 换设备后可以重新挂上 SSE，看到已完成的步骤和正文；
 * - 服务重启后可以把残留的 running 任务标记为 interrupted，供玩家一键续跑。
 */

import { pool } from "../db/pool.js";
import { logger } from "../logger.js";

export type AgentTaskStatus =
  | "queued"
  | "running"
  | "done"
  | "partial"
  | "blocked"
  | "error"
  | "cancelled"
  | "interrupted";

export interface AgentTask {
  id: string;
  sessionId: string;
  ownerId: string;
  message: string;
  status: AgentTaskStatus;
  reply: string | null;
  error: string | null;
  rounds: number;
  toolCalls: number;
  cancelRequested: boolean;
  parentTaskId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface AgentTaskEventRow {
  seq: number;
  type: string;
  name: string | null;
  content: string;
  createdAt: string;
}

interface TaskRow {
  id: string;
  session_id: string;
  owner_id: string;
  message: string;
  status: AgentTaskStatus;
  reply: string | null;
  error: string | null;
  rounds: number;
  tool_calls: number;
  cancel_requested: boolean;
  parent_task_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

function toTask(row: TaskRow): AgentTask {
  return {
    id: row.id,
    sessionId: row.session_id,
    ownerId: row.owner_id,
    message: row.message,
    status: row.status,
    reply: row.reply,
    error: row.error,
    rounds: row.rounds,
    toolCalls: row.tool_calls,
    cancelRequested: row.cancel_requested,
    parentTaskId: row.parent_task_id,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

const ACTIVE_STATUSES: AgentTaskStatus[] = ["queued", "running"];

export async function createTask(input: {
  id: string;
  sessionId: string;
  ownerId: string;
  message: string;
  parentTaskId?: string | null;
}): Promise<AgentTask> {
  const now = new Date().toISOString();
  const result = await pool.query<TaskRow>(
    `INSERT INTO agent_tasks
       (id, session_id, owner_id, message, status, parent_task_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'queued', $5, $6, $6)
     RETURNING *`,
    [input.id, input.sessionId, input.ownerId, input.message, input.parentTaskId ?? null, now]
  );
  return toTask(result.rows[0]);
}

export async function getTask(id: string): Promise<AgentTask | null> {
  const result = await pool.query<TaskRow>("SELECT * FROM agent_tasks WHERE id = $1", [id]);
  return result.rows[0] ? toTask(result.rows[0]) : null;
}

export async function listTasks(sessionId: string, limit = 20): Promise<AgentTask[]> {
  // limit 可能来自 query string（"abc" → NaN），NaN 传给 LIMIT 会让 PG 直接报错
  const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 100) : 20;
  const result = await pool.query<TaskRow>(
    "SELECT * FROM agent_tasks WHERE session_id = $1 ORDER BY created_at DESC LIMIT $2",
    [sessionId, safeLimit]
  );
  return result.rows.map(toTask);
}

export async function findActiveTask(sessionId: string): Promise<AgentTask | null> {
  const result = await pool.query<TaskRow>(
    `SELECT * FROM agent_tasks
      WHERE session_id = $1 AND status = ANY($2)
      ORDER BY created_at DESC LIMIT 1`,
    [sessionId, ACTIVE_STATUSES]
  );
  return result.rows[0] ? toTask(result.rows[0]) : null;
}

export async function updateTask(
  id: string,
  patch: {
    status?: AgentTaskStatus;
    reply?: string | null;
    error?: string | null;
    rounds?: number;
    toolCalls?: number;
    startedAt?: string | null;
    finishedAt?: string | null;
    cancelRequested?: boolean;
  }
): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [];
  const push = (column: string, value: unknown) => {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  };
  if (patch.status !== undefined) push("status", patch.status);
  if (patch.reply !== undefined) push("reply", patch.reply);
  if (patch.error !== undefined) push("error", patch.error);
  if (patch.rounds !== undefined) push("rounds", patch.rounds);
  if (patch.toolCalls !== undefined) push("tool_calls", patch.toolCalls);
  if (patch.startedAt !== undefined) push("started_at", patch.startedAt);
  if (patch.finishedAt !== undefined) push("finished_at", patch.finishedAt);
  if (patch.cancelRequested !== undefined) push("cancel_requested", patch.cancelRequested);
  push("updated_at", new Date().toISOString());

  values.push(id);
  await pool.query(
    `UPDATE agent_tasks SET ${sets.join(", ")} WHERE id = $${values.length}`,
    values
  );
}

export async function appendTaskEvent(input: {
  taskId: string;
  seq: number;
  type: string;
  name?: string | null;
  content: string;
}): Promise<void> {
  await pool.query(
    `INSERT INTO agent_task_events (task_id, seq, type, name, content, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (task_id, seq) DO NOTHING`,
    [
      input.taskId,
      input.seq,
      input.type,
      input.name ?? null,
      input.content,
      new Date().toISOString(),
    ]
  );
}

export async function listTaskEvents(
  taskId: string,
  afterSeq = 0,
  limit = 5000
): Promise<AgentTaskEventRow[]> {
  const result = await pool.query<{
    seq: number;
    type: string;
    name: string | null;
    content: string;
    created_at: string;
  }>(
    `SELECT seq, type, name, content, created_at
       FROM agent_task_events
      WHERE task_id = $1 AND seq > $2
      ORDER BY seq ASC
      LIMIT $3`,
    [taskId, afterSeq, limit]
  );
  return result.rows.map((row) => ({
    seq: row.seq,
    type: row.type,
    name: row.name,
    content: row.content,
    createdAt: row.created_at,
  }));
}

/** 服务启动时调用：上次进程崩溃/重启留下的 running/queued 任务标记为中断 */
export async function markOrphanTasksInterrupted(): Promise<number> {
  const result = await pool.query(
    `UPDATE agent_tasks
        SET status = 'interrupted',
            finished_at = $1,
            updated_at = $1
      WHERE status = ANY($2)
      RETURNING id`,
    [new Date().toISOString(), ACTIVE_STATUSES]
  );
  const count = result.rowCount ?? 0;
  if (count > 0) {
    logger.warn("task", "orphan tasks marked interrupted after restart", { count });
  }
  return count;
}