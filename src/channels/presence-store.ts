/**
 * 用户状态档案存储层 —— user_presence 表
 *
 * 主动关怀的感知依据：最近活跃时间、近期情绪、当日主动次数、上次主动时间。
 * 调度器据此判断「该不该主动开口、多久没聊、今天已经打扰过几次、距上一条隔了多久」。
 *
 * 并发约定：
 *  - 当日额度与最小间隔通过单条 SQL 原子「占位」（claimProactiveSlot），
 *    先占位再生成，避免两次扫描同时读到旧计数而各发一条；
 *  - 占位在生成失败时可释放（releaseProactiveSlot），不会白烧当日额度。
 */

import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { dateKey } from "../utils/local-time.js";

export interface Presence {
  ownerId: string;
  lastActiveAt: string | null;
  lastMessageAt: string | null;
  recentEmotion: string;
  recentEmotionIntensity: number;
  notes: string;
  proactiveCountToday: number;
  proactiveDate: string;
  lastProactiveAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface PresenceRow {
  owner_id: string;
  last_active_at: string | null;
  last_message_at: string | null;
  recent_emotion: string;
  recent_emotion_intensity: number;
  notes: string;
  proactive_count_today: number;
  proactive_date: string;
  last_proactive_at: string | null;
  created_at: string;
  updated_at: string;
}

function rowToPresence(row: PresenceRow): Presence {
  return {
    ownerId: row.owner_id,
    lastActiveAt: row.last_active_at,
    lastMessageAt: row.last_message_at,
    recentEmotion: row.recent_emotion,
    recentEmotionIntensity: Number(row.recent_emotion_intensity),
    notes: row.notes,
    proactiveCountToday: row.proactive_count_today,
    proactiveDate: row.proactive_date,
    lastProactiveAt: row.last_proactive_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 读取档案；不存在返回 null（首次对话时再建档） */
export async function getPresence(ownerId: string): Promise<Presence | null> {
  const { rows } = await pool.query<PresenceRow>(
    `SELECT * FROM user_presence WHERE owner_id = $1`,
    [ownerId]
  );
  return rows[0] ? rowToPresence(rows[0]) : null;
}

// ── 活跃时间写库防抖 ─────────────────────────────────────────
// 内存里记录每次消息的活跃时刻，数据库按窗口节流写入。
// 主动关怀的空闲判定优先取内存值，避免「防抖窗口内用户正在聊天却被判定为空闲」。

interface TouchMemo {
  lastActiveMs: number;
  emotion?: string;
  intensity?: number;
  lastWriteMs: number;
  timer?: ReturnType<typeof setTimeout>;
}

const touchMemo = new Map<string, TouchMemo>();

/** 是否应当立刻写库（导出的纯函数，便于单测） */
export function shouldWriteNow(
  lastWriteMs: number | undefined,
  nowMs: number,
  debounceSec: number
): boolean {
  if (debounceSec <= 0) return true;
  if (lastWriteMs === undefined) return true;
  return nowMs - lastWriteMs >= debounceSec * 1000;
}

/** 内存中该用户最近一次活跃时刻（毫秒）；没有记录返回 null */
export function noteLastActiveMs(ownerId: string): number | null {
  return touchMemo.get(ownerId)?.lastActiveMs ?? null;
}

/** 清空内存防抖状态（测试与关闭时使用） */
export function resetPresenceMemo(): void {
  for (const memo of touchMemo.values()) {
    if (memo.timer) clearTimeout(memo.timer);
  }
  touchMemo.clear();
}

/** 真正写库 */
async function writeTouch(
  ownerId: string,
  timestamp: string,
  emotion?: string,
  intensity?: number
): Promise<void> {
  await pool.query(
    `INSERT INTO user_presence
       (owner_id, last_active_at, last_message_at, recent_emotion, recent_emotion_intensity,
        proactive_count_today, proactive_date, created_at, updated_at)
     VALUES ($1, $2, $2, COALESCE($3, 'neutral'), COALESCE($4, 0), 0, '', $5, $5)
     ON CONFLICT (owner_id) DO UPDATE SET
       last_active_at = $2,
       last_message_at = $2,
       recent_emotion = COALESCE($3, user_presence.recent_emotion),
       recent_emotion_intensity = COALESCE($4, user_presence.recent_emotion_intensity),
       updated_at = $5`,
    [ownerId, timestamp, emotion ?? null, intensity ?? null, timestamp]
  );
}

/**
 * 记录一次用户活跃（收到用户消息时调用）。
 * 高频消息时按 `PRESENCE_TOUCH_DEBOUNCE_SEC` 节流写库，尾部补一次写，内存值始终最新。
 */
export async function touchActive(
  ownerId: string,
  emotion?: string,
  intensity?: number
): Promise<void> {
  const nowMs = Date.now();
  const memo = touchMemo.get(ownerId) ?? { lastActiveMs: nowMs, lastWriteMs: 0 };
  memo.lastActiveMs = nowMs;
  if (emotion) {
    memo.emotion = emotion;
    memo.intensity = intensity;
  }
  touchMemo.set(ownerId, memo);

  const debounceSec = config.presence.touchDebounceSec;
  if (shouldWriteNow(memo.lastWriteMs || undefined, nowMs, debounceSec)) {
    if (memo.timer) {
      clearTimeout(memo.timer);
      memo.timer = undefined;
    }
    memo.lastWriteMs = nowMs;
    await writeTouch(ownerId, new Date(nowMs).toISOString(), memo.emotion, memo.intensity);
    return;
  }

  // 窗口内：安排一次尾部写入，把最后一次活跃时间落库
  if (memo.timer) return;
  const remaining = Math.max(1000, debounceSec * 1000 - (nowMs - memo.lastWriteMs));
  memo.timer = setTimeout(() => {
    const latest = touchMemo.get(ownerId);
    if (!latest) return;
    latest.timer = undefined;
    latest.lastWriteMs = Date.now();
    void writeTouch(
      ownerId,
      new Date(latest.lastActiveMs).toISOString(),
      latest.emotion,
      latest.intensity
    ).catch((err) =>
      logger.warn("presence", "debounced touch write failed", {
        ownerId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }, remaining);
  memo.timer.unref?.();
}

// ── 主动消息额度占位 ────────────────────────────────────────

export interface ClaimResult {
  claimed: boolean;
  countToday: number;
}

/**
 * 原子占位：满足「当日额度未满」且「距上一条主动消息已过最小间隔」时才 +1 并记录时间。
 * 新用户（无档案行）首次调用会建档并直接占位。
 */
export async function claimProactiveSlot(
  ownerId: string,
  options: { maxPerDay: number; minIntervalMinutes: number; now?: Date }
): Promise<ClaimResult> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const today = dateKey(now, config.proactive.timezone);
  const cutoffIso = new Date(now.getTime() - options.minIntervalMinutes * 60_000).toISOString();

  const { rows } = await pool.query<{ proactive_count_today: number }>(
    `INSERT INTO user_presence
       (owner_id, proactive_count_today, proactive_date, last_proactive_at, created_at, updated_at)
     VALUES ($1, 1, $2, $3, $3, $3)
     ON CONFLICT (owner_id) DO UPDATE SET
       proactive_count_today = CASE
         WHEN user_presence.proactive_date = $2 THEN user_presence.proactive_count_today + 1
         ELSE 1
       END,
       proactive_date = $2,
       last_proactive_at = $3,
       updated_at = $3
     WHERE (user_presence.proactive_date <> $2 OR user_presence.proactive_count_today < $4)
       AND (user_presence.last_proactive_at IS NULL OR user_presence.last_proactive_at <= $5)
     RETURNING proactive_count_today`,
    [ownerId, today, nowIso, options.maxPerDay, cutoffIso]
  );

  if (rows.length === 0) return { claimed: false, countToday: 0 };
  return { claimed: true, countToday: rows[0].proactive_count_today };
}

/** 生成失败时释放刚占用的额度（保留 last_proactive_at，避免立刻重试刷屏） */
export async function releaseProactiveSlot(ownerId: string, now = new Date()): Promise<void> {
  const today = dateKey(now, config.proactive.timezone);
  await pool.query(
    `UPDATE user_presence
        SET proactive_count_today = CASE WHEN proactive_count_today > 0 THEN proactive_count_today - 1 ELSE 0 END,
            updated_at = $2
      WHERE owner_id = $1 AND proactive_date = $3`,
    [ownerId, now.toISOString(), today]
  );
}

/** 更新备注（例如「最近在备考」「今天加班」一类长期状态） */
export async function updateNotes(ownerId: string, notes: string): Promise<void> {
  const now = new Date().toISOString();
  await pool.query(
    `INSERT INTO user_presence (owner_id, notes, created_at, updated_at)
     VALUES ($1, $2, $3, $3)
     ON CONFLICT (owner_id) DO UPDATE SET notes = $2, updated_at = $3`,
    [ownerId, notes.slice(0, 500), now]
  );
}

/** 列出所有有档案的用户（调度器遍历主动关怀用） */
export async function listOwners(): Promise<Presence[]> {
  const { rows } = await pool.query<PresenceRow>(
    `SELECT * FROM user_presence ORDER BY last_active_at ASC NULLS FIRST`
  );
  return rows.map(rowToPresence);
}

/**
 * 汇总 sessions 表里出现过、但还没建档的 owner。
 * 兜底场景：历史数据或建档失败时，调度器不会漏掉有对话记录的用户。
 */
export async function listOrphanOwners(): Promise<string[]> {
  const { rows } = await pool.query<{ owner_id: string }>(
    `SELECT DISTINCT s.owner_id FROM sessions s
     LEFT JOIN user_presence p ON p.owner_id = s.owner_id
     WHERE p.owner_id IS NULL`
  );
  return rows.map((r) => r.owner_id).filter(Boolean);
}
