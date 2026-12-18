/**
 * 主动对话服务 —— 服务端自主生成并投递关怀/问候消息
 *
 * 与旧版硬编码问候的区别：
 *  - 基于用户档案（最近活跃、近期情绪、长期记忆）现场调 LLM 生成；
 *  - 频控为「原子占位」：当日额度 + 两条消息最小间隔，受静默时段约束；
 *  - 消息先落 outbox，再经 Transport 投递，离线可补发；
 *  - 生成的消息同时写入会话历史，保持多轮连贯；
 *  - 支持 AbortSignal：服务关闭时中止在途生成，且不占用当日额度。
 */

import { chat } from "../llm/client.js";
import { recallLongTermMemories } from "../agent/long-term-memory.js";
import {
  getRecentStoredMessages,
  saveConversationTurn,
  listSessions,
} from "../db/conversation-store.js";
import {
  getPresence,
  claimProactiveSlot,
  releaseProactiveSlot,
  listOwners,
  listOrphanOwners,
  noteLastActiveMs,
  type Presence,
} from "./presence-store.js";
import { savePending, markDelivered, markFailed } from "./outbox-store.js";
import { deliver } from "./transport.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { dateKey, minutesOfDay, parseClock } from "../utils/local-time.js";
import type { OutboundMessage } from "./types.js";

/** 主动消息正文硬截断（与主聊天链路的长度量级一致） */
const MAX_PROACTIVE_CHARS = 300;

/** 静默时段判断（用户时区，支持跨零点，如 23:00–08:00） */
export function isQuietHour(now = new Date(), timeZone = config.proactive.timezone): boolean {
  const start = parseClock(config.proactive.quietStart);
  const end = parseClock(config.proactive.quietEnd);
  if (Number.isNaN(start) || Number.isNaN(end)) return false;
  const cur = minutesOfDay(now, timeZone);
  if (start === end) return false;
  if (start < end) return cur >= start && cur < end;
  // 跨零点：start 晚于 end
  return cur >= start || cur < end;
}

/** 距上次活跃的分钟数；无任何线索返回 null */
export function resolveIdleMinutes(args: {
  presenceLastActiveAt?: string | null;
  sessionUpdatedAt?: string | null;
  memoryLastActiveMs?: number | null;
  nowMs?: number;
}): number | null {
  const nowMs = args.nowMs ?? Date.now();
  const candidates: number[] = [];

  const parse = (value?: string | null) => {
    if (!value) return;
    const t = Date.parse(value);
    if (!Number.isNaN(t)) candidates.push(t);
  };

  parse(args.presenceLastActiveAt);
  parse(args.sessionUpdatedAt);
  if (typeof args.memoryLastActiveMs === "number") candidates.push(args.memoryLastActiveMs);

  if (candidates.length === 0) return null;
  // 取最新的活跃时刻，避免防抖窗口内被判为空闲
  return (nowMs - Math.max(...candidates)) / 60_000;
}

/** 组装主动消息生成提示词 */
function buildProactivePrompt(args: {
  presence: Presence | null;
  memories: string[];
  recentTexts: string[];
  idleMin: number | null;
}): { system: string; user: string } {
  const { presence, memories, recentTexts, idleMin } = args;

  const memoryBlock =
    memories.length > 0
      ? `你记得的关于玩家的信息：\n- ${memories.join("\n- ")}`
      : "目前还没有关于玩家的长期记忆。";

  const recentBlock =
    recentTexts.length > 0
      ? `最近几轮对话（了解上下文，不要重复刚说过的话）：\n${recentTexts
          .map((t, i) => `${i + 1}. ${t}`)
          .join("\n")}`
      : "最近没有对话记录。";

  const idleBlock =
    idleMin === null
      ? "不知道玩家上次什么时候在线。"
      : `玩家已经约 ${Math.round(idleMin)} 分钟没有发言。`;

  const emotion =
    presence?.recentEmotion && presence.recentEmotion !== "neutral"
      ? `近期情绪：${presence.recentEmotion}（强度 ${presence.recentEmotionIntensity}）。`
      : "近期没有明显情绪记录。";

  return {
    system: [
      "你是银狼，在自己的聊天频道里主动找玩家说一句话。",
      "规则：",
      "1. 这是你主动开口，不是回答提问；自然、简短，1-2 句话，最多不超过 3 句。",
      "2. 贴合银狼人设：轻飘飘、带一点傲娇和游戏感，但不要堆术语；可以轻吐槽，也可以在亲近时流露一点关心。",
      "3. 关心要有分寸：不要长篇安慰，不要客服腔，不要说「很高兴为您服务」一类话。",
      "4. 不要编造玩家说过的事、不要虚构现实动作；信息不足就从日常问候切入。",
      "5. 只输出要说的那句话本身，不要加引号、不要写思考过程、不要写「主动消息」一类前缀。",
      "6. 必须是中文口语，不要输出英文分析句、不要复述规则、不要出现「请生成」「作为银狼」「need produce」「active message」这类字样。",
      "7. 不要提模型、提示词、系统、工具、任务状态、配置文件这些后台概念。",
    ].join("\n"),
    user: [
      `${idleBlock}`,
      `${emotion}`,
      memoryBlock,
      recentBlock,
      "（以上是当前情境。）",
    ].join("\n"),
  };
}

/** 清洗模型输出：去引号、去前缀、截断；发现内部推理/提示词泄漏则丢弃 */
export function cleanProactiveReply(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^["「『]|["」』]$/g, "")
    .replace(/^(主动消息|问候|关怀)[：:]\s*/g, "")
    .replace(/\s+/g, " ")
    .slice(0, MAX_PROACTIVE_CHARS)
    .trim();
  if (!cleaned) return "";
  const leakPatterns = [
    /请生成/,
    /作为银狼|扮演银狼/,
    /need produce|we need|as 银狼|active message|thinking process/i,
    /^\s*(rule|rules|step)\s*\d*/i,
    /思考过程|分析过程|推理步骤/,
  ];
  if (leakPatterns.some((pattern) => pattern.test(cleaned))) return "";
  // 英文分析句通常远多于中文；正常银狼口吻不会整段英文
  const han = (cleaned.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  const latinWords = (cleaned.match(/[A-Za-z]{2,}/g) ?? []).length;
  if (latinWords > 8 && han < latinWords * 2) return "";
  return cleaned;
}

/**
 * 为单个用户生成并投递一条主动消息。
 * @returns true=已生成并尝试投递；false=被规则跳过或生成失败
 */
export async function sendProactiveMessage(
  ownerId: string,
  channel: "web" | "wechat" | "qq" = "web",
  signal?: AbortSignal
): Promise<boolean> {
  if (!config.proactive.enabled) return false;
  if (signal?.aborted) return false;
  if (isQuietHour()) {
    logger.debug("proactive", "skipped: quiet hour", { ownerId });
    return false;
  }

  const presence = await getPresence(ownerId);

  // 找到该用户最近活跃的会话；没有则用 default。会话时间也作为空闲判定线索。
  const recentSessions = await listSessions(1, ownerId);
  const sessionId = recentSessions[0]?.id ?? "default";

  const idleMin = resolveIdleMinutes({
    presenceLastActiveAt: presence?.lastActiveAt,
    sessionUpdatedAt: recentSessions[0]?.updatedAt,
    memoryLastActiveMs: noteLastActiveMs(ownerId),
  });
  if (idleMin !== null && idleMin < config.proactive.minIdleMinutes) {
    logger.debug("proactive", "skipped: too soon", { ownerId, idleMin: Math.round(idleMin) });
    return false;
  }

  // 原子占位：当日额度 + 最小间隔都在这一步判定，先占位再生成，避免并发各发一条
  const claim = await claimProactiveSlot(ownerId, {
    maxPerDay: config.proactive.maxPerDay,
    minIntervalMinutes: config.proactive.minIntervalMinutes,
  });
  if (!claim.claimed) {
    logger.debug("proactive", "skipped: quota or interval", { ownerId });
    return false;
  }

  const releaseOnFailure = async (reason: string) => {
    try {
      await releaseProactiveSlot(ownerId);
    } catch (err) {
      logger.warn("proactive", "release slot failed", {
        ownerId,
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  try {
    // 召回长期记忆 + 最近对话，作为生成上下文
    const memories = (await recallLongTermMemories(ownerId, "玩家近况 喜好 状态", 6))
      .map((m) => m.content)
      .filter(Boolean);

    const recentStored = await getRecentStoredMessages(sessionId, 8);
    const recentTexts = recentStored
      .slice(-6)
      .map((m) => `${m.role === "user" ? "玩家" : "银狼"}：${m.content}`);

    const { system, user } = buildProactivePrompt({ presence, memories, recentTexts, idleMin });

    const raw = await chat({
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.9,
      maxTokens: 160,
      maxRetries: 1,
      signal,
    });

    if (signal?.aborted) {
      await releaseOnFailure("aborted");
      logger.info("proactive", "generation aborted by shutdown", { ownerId });
      return false;
    }

    const reply = cleanProactiveReply(raw);
    if (!reply) {
      await releaseOnFailure("empty reply");
      logger.warn("proactive", "empty reply, dropped", { ownerId });
      return false;
    }

    // 落会话历史：把主动消息记为助手侧发言，保持上下文连贯
    try {
      await saveConversationTurn(sessionId, "（主动开口）", reply, ownerId);
    } catch (err) {
      logger.warn("proactive", "persist turn failed", {
        ownerId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const outbound: OutboundMessage = {
      channel,
      receiverId: ownerId,
      ownerId,
      sessionId,
      source: "proactive",
      text: reply,
      withVoice: config.proactive.voiceEnabled,
    };

    const outboxId = await savePending(outbound);
    const delivered = await deliver(outbound);

    if (delivered > 0) {
      await markDelivered(outboxId);
      logger.info("proactive", "message delivered", {
        ownerId,
        channel,
        outboxId,
        countToday: claim.countToday,
        text: reply.slice(0, 40),
      });
    } else {
      // 通道离线：保持 pending，由 outbox 补发器重投
      await markFailed(outboxId, "no online transport");
      logger.info("proactive", "message parked in outbox", {
        ownerId,
        channel,
        outboxId,
        countToday: claim.countToday,
        text: reply.slice(0, 40),
      });
    }
    return true;
  } catch (err) {
    await releaseOnFailure("generate failed");
    logger.error("proactive", "llm generate failed", {
      ownerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * 扫描全部候选用户，逐个尝试主动关怀。
 * 由调度器周期调用；单个用户失败不影响其他人。
 */
export async function scanProactiveCandidates(signal?: AbortSignal): Promise<number> {
  const owners = await listOwners();
  const knownIds = new Set(owners.map((p) => p.ownerId));
  // 兜底：有对话记录但尚未建档的 owner（历史数据 / 建档失败）
  for (const orphan of await listOrphanOwners()) {
    if (!knownIds.has(orphan)) {
      owners.push({
        ownerId: orphan,
        lastActiveAt: null,
        lastMessageAt: null,
        recentEmotion: "neutral",
        recentEmotionIntensity: 0,
        notes: "",
        proactiveCountToday: 0,
        proactiveDate: "",
        lastProactiveAt: null,
        createdAt: "",
        updatedAt: "",
      });
    }
  }

  let sent = 0;
  for (const presence of owners) {
    if (signal?.aborted) break;
    try {
      if (await sendProactiveMessage(presence.ownerId, "web", signal)) sent += 1;
    } catch (err) {
      logger.error("proactive", "scan candidate failed", {
        ownerId: presence.ownerId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return sent;
}

/** 当日主动消息汇总（健康检查用） */
export async function proactiveStats(
  timeZone = config.proactive.timezone
): Promise<{ owners: number; sentToday: number }> {
  const today = dateKey(new Date(), timeZone);
  const owners = await listOwners();
  const sentToday = owners
    .filter((p) => p.proactiveDate === today)
    .reduce((sum, p) => sum + p.proactiveCountToday, 0);
  return { owners: owners.length, sentToday };
}
