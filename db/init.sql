-- ============================================================
-- Silver Wolf Agent — PostgreSQL 初始化脚本
-- ============================================================

-- 启用 UUID 扩展（如果后续需要用 UUID 类型）
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ============================================================
-- 1. sessions — 对话会话
-- ============================================================
CREATE TABLE IF NOT EXISTS sessions (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL DEFAULT 'local-default',
    title        TEXT NOT NULL DEFAULT '新对话',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
    ON sessions(updated_at);

CREATE INDEX IF NOT EXISTS idx_sessions_owner_id
    ON sessions(owner_id);

-- ============================================================
-- 2. messages — 对话消息
-- ============================================================
CREATE TABLE IF NOT EXISTS messages (
    id           SERIAL PRIMARY KEY,
    session_id   TEXT NOT NULL,
    role         TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content      TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    process      JSONB,               -- 该条助手回复的"查看过程"步骤（[{name, content}]）
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_messages_session_id_id
    ON messages(session_id, id);

-- ============================================================
-- 3. session_summaries — 会话摘要记忆
-- ============================================================
CREATE TABLE IF NOT EXISTS session_summaries (
    session_id                  TEXT PRIMARY KEY,
    content                     TEXT NOT NULL,
    summarized_through_message_id INTEGER NOT NULL DEFAULT 0,
    updated_at                  TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

-- ============================================================
-- 4. tool_runs — 工具运行记录
-- ============================================================
CREATE TABLE IF NOT EXISTS tool_runs (
    id            SERIAL PRIMARY KEY,
    session_id    TEXT NOT NULL,
    tool_type     TEXT NOT NULL,
    intent        TEXT NOT NULL,
    query         TEXT NOT NULL,
    queries_json  TEXT NOT NULL,
    provider      TEXT NOT NULL,
    results_json  TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'success',
    error         TEXT,
    fetched_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tool_runs_session_id_id
    ON tool_runs(session_id, id DESC);

-- ============================================================
-- 5. users — 用户
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    email         TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    display_name  TEXT NOT NULL DEFAULT '',
    avatar_url    TEXT NOT NULL DEFAULT '',
    role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin', 'super_admin')),
    created_at    TEXT NOT NULL
);

-- ============================================================
-- 6. user_tokens — 登录令牌
--    注意：token 列存储的是令牌的 SHA-256 哈希（非明文），
--    明文令牌仅在登录/注册响应中一次性返回给客户端。
-- ============================================================
CREATE TABLE IF NOT EXISTS user_tokens (
    token       TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_tokens_user_id
    ON user_tokens(user_id);

-- ============================================================
-- 7. email_verification_codes — 邮箱验证码
-- ============================================================
CREATE TABLE IF NOT EXISTS email_verification_codes (
    email       TEXT NOT NULL,
    code        TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_email_verification_codes_email
    ON email_verification_codes(email);

-- ============================================================
-- 8. long_term_memories — 长期记忆
-- ============================================================
CREATE TABLE IF NOT EXISTS long_term_memories (
    id                SERIAL PRIMARY KEY,
    owner_id          TEXT NOT NULL,
    memory_key        TEXT NOT NULL,
    category          TEXT NOT NULL,
    content           TEXT NOT NULL,
    keywords_json     TEXT NOT NULL DEFAULT '[]',
    status            TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'active', 'forgotten')),
    evidence_count    INTEGER NOT NULL DEFAULT 1,
    confidence        REAL NOT NULL DEFAULT 0.5,
    explicit          INTEGER NOT NULL DEFAULT 0,
    source_session_id TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL,
    last_recalled_at  TEXT,
    UNIQUE(owner_id, memory_key)
);

CREATE INDEX IF NOT EXISTS idx_long_term_memories_owner_status
    ON long_term_memories(owner_id, status, updated_at DESC);

-- ============================================================
-- 9. llm_model_configs — 大模型配置
-- ============================================================
CREATE TABLE IF NOT EXISTS llm_model_configs (
    id          TEXT PRIMARY KEY,
    label       TEXT NOT NULL,
    provider    TEXT NOT NULL,
    base_url    TEXT NOT NULL,
    model       TEXT NOT NULL,
    api_key     TEXT NOT NULL,
    active      INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
    built_in    INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1)),
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

-- 部分唯一索引：同一时间只能有一个 active=1 的配置
CREATE UNIQUE INDEX IF NOT EXISTS idx_llm_model_configs_single_active
    ON llm_model_configs(active)
    WHERE active = 1;

-- ============================================================
-- 10. reminders — 主动提醒（感知层）
--    remind_at 为到期时间（ISO 8601 文本），repeat 支持 none/daily/weekly
-- ============================================================
CREATE TABLE IF NOT EXISTS reminders (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    title        TEXT NOT NULL,
    message      TEXT NOT NULL,
    remind_at    TEXT NOT NULL,
    repeat       TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none', 'daily', 'weekly')),
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'fired', 'cancelled')),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reminders_owner_status
    ON reminders(owner_id, status);

CREATE INDEX IF NOT EXISTS idx_reminders_remind_at
    ON reminders(status, remind_at);

-- ============================================================
-- 11. agent_tasks — 长任务（后台运行 / 断线重连 / 可取消）
-- ============================================================
CREATE TABLE IF NOT EXISTS agent_tasks (
    id               TEXT PRIMARY KEY,
    session_id       TEXT NOT NULL,
    owner_id         TEXT NOT NULL DEFAULT 'local-default',
    message          TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'queued',   -- queued|running|done|partial|blocked|error|cancelled|interrupted
    reply            TEXT,
    error            TEXT,
    rounds           INTEGER NOT NULL DEFAULT 0,
    tool_calls       INTEGER NOT NULL DEFAULT 0,
    cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
    parent_task_id   TEXT,
    created_at       TEXT NOT NULL,
    started_at       TEXT,
    finished_at      TEXT,
    updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_session
    ON agent_tasks(session_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_status
    ON agent_tasks(status);

-- 任务事件流：步骤 / 来源卡片 / 正文检查点（delta 不逐条落库，按秒打快照）
CREATE TABLE IF NOT EXISTS agent_task_events (
    id         SERIAL PRIMARY KEY,
    task_id    TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    type       TEXT NOT NULL,
    name       TEXT,
    content    TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_task_events_task_seq
    ON agent_task_events(task_id, seq);

-- ============================================================
-- 12. channel_bindings — 通道会话映射
--     外部 IM 账号（微信 wxid / QQ uin） ↔ 内部 owner_id / session_id
--     一个外部身份在同一通道只绑定一个内部身份。
-- ============================================================
CREATE TABLE IF NOT EXISTS channel_bindings (
    id                  SERIAL PRIMARY KEY,
    channel             TEXT NOT NULL CHECK (channel IN ('web','wechat','qq')),
    external_id         TEXT NOT NULL,
    external_name       TEXT NOT NULL DEFAULT '',
    owner_id            TEXT NOT NULL DEFAULT 'local-default',
    session_id          TEXT NOT NULL DEFAULT 'default',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE(channel, external_id)
);

CREATE INDEX IF NOT EXISTS idx_channel_bindings_owner
    ON channel_bindings(owner_id);

-- ============================================================
-- 13. outbox_messages — 出站消息离线箱
--     Agent 主动/被动产生的消息先落库，再由 Transport 投递；
--     通道离线时保持 pending，重连后补发，避免「页面/通道一关消息就丢」。
-- ============================================================
CREATE TABLE IF NOT EXISTS outbox_messages (
    id              SERIAL PRIMARY KEY,
    channel         TEXT NOT NULL CHECK (channel IN ('web','wechat','qq')),
    receiver_id     TEXT NOT NULL,
    owner_id        TEXT NOT NULL DEFAULT 'local-default',
    session_id      TEXT NOT NULL DEFAULT 'default',
    source          TEXT NOT NULL DEFAULT 'reply' CHECK (source IN ('reply','proactive','reminder')),
    text            TEXT NOT NULL,
    with_voice      INTEGER NOT NULL DEFAULT 0 CHECK (with_voice IN (0, 1)),
    voice           TEXT NOT NULL DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','delivered','failed','skipped')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TEXT NOT NULL,
    delivered_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_status_created
    ON outbox_messages(status, created_at);

CREATE INDEX IF NOT EXISTS idx_outbox_owner
    ON outbox_messages(owner_id, status);

-- ============================================================
-- 14. user_presence — 用户状态档案（主动关怀的感知依据）
--     记录最近活跃、近期情绪、未完成事项等；主动消息生成时读取，避免凭空问候。
-- ============================================================
CREATE TABLE IF NOT EXISTS user_presence (
    owner_id            TEXT PRIMARY KEY,
    last_active_at      TEXT,
    last_message_at     TEXT,
    recent_emotion      TEXT NOT NULL DEFAULT 'neutral',
    recent_emotion_intensity REAL NOT NULL DEFAULT 0,
    notes               TEXT NOT NULL DEFAULT '',
    proactive_count_today INTEGER NOT NULL DEFAULT 0,
    proactive_date      TEXT NOT NULL DEFAULT '',
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

-- 全局应用设置（key/value）：如 TTS 引擎选择等用户可在设置面板里改的偏好
CREATE TABLE IF NOT EXISTS app_settings (
    key            TEXT PRIMARY KEY,
    value          TEXT NOT NULL,
    updated_at     TEXT NOT NULL
);

-- 增量列：已建库的环境补上「上次主动消息时间」，用于两条主动消息的最小间隔判定。
-- CREATE TABLE IF NOT EXISTS 不会给既有表补列，因此单独 ALTER（幂等）。
ALTER TABLE user_presence
    ADD COLUMN IF NOT EXISTS last_proactive_at TEXT;
