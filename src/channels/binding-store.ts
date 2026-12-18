/**
 * 通道会话映射存储层 —— channel_bindings 表 CRUD
 *
 * 外部 IM 身份（微信 wxid / QQ uin）绑定到内部 ownerId 与 sessionId。
 * web 通道默认不入库：匿名本地用户走 local-default / default。
 */

import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import type { ChannelKind } from "./types.js";

export interface ChannelBinding {
  id: number;
  channel: ChannelKind;
  externalId: string;
  externalName: string;
  ownerId: string;
  sessionId: string;
  createdAt: string;
  updatedAt: string;
}

interface BindingRow {
  id: number;
  channel: string;
  external_id: string;
  external_name: string;
  owner_id: string;
  session_id: string;
  created_at: string;
  updated_at: string;
}

function rowToBinding(row: BindingRow): ChannelBinding {
  return {
    id: row.id,
    channel: row.channel as ChannelKind,
    externalId: row.external_id,
    externalName: row.external_name,
    ownerId: row.owner_id,
    sessionId: row.session_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 按通道 + 外部 ID 查询绑定；不存在返回 null */
export async function getBinding(
  channel: ChannelKind,
  externalId: string
): Promise<ChannelBinding | null> {
  const { rows } = await pool.query<BindingRow>(
    `SELECT * FROM channel_bindings WHERE channel = $1 AND external_id = $2`,
    [channel, externalId]
  );
  return rows[0] ? rowToBinding(rows[0]) : null;
}

/**
 * 绑定（或更新已有绑定的昵称 / 会话）。
 * 首次接入某外部身份时，分配内部 ownerId 与 sessionId。
 */
export async function upsertBinding(input: {
  channel: ChannelKind;
  externalId: string;
  externalName?: string;
  ownerId: string;
  sessionId: string;
}): Promise<ChannelBinding> {
  const now = new Date().toISOString();
  const { rows } = await pool.query<BindingRow>(
    `INSERT INTO channel_bindings
       (channel, external_id, external_name, owner_id, session_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (channel, external_id) DO UPDATE SET
       external_name = COALESCE(NULLIF($3, ''), channel_bindings.external_name),
       owner_id = EXCLUDED.owner_id,
       session_id = EXCLUDED.session_id,
       updated_at = $7
     RETURNING *`,
    [
      input.channel,
      input.externalId,
      input.externalName ?? "",
      input.ownerId,
      input.sessionId,
      now,
      now,
    ]
  );
  logger.debug("channel-binding", "upsert", {
    channel: input.channel,
    externalId: input.externalId,
    ownerId: input.ownerId,
  });
  return rowToBinding(rows[0]);
}

/** 列出某内部用户绑定的全部外部身份 */
export async function listBindingsByOwner(ownerId: string): Promise<ChannelBinding[]> {
  const { rows } = await pool.query<BindingRow>(
    `SELECT * FROM channel_bindings WHERE owner_id = $1 ORDER BY created_at ASC`,
    [ownerId]
  );
  return rows.map(rowToBinding);
}
