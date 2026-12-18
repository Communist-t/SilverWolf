/**
 * 提醒 API —— /reminders
 *
 * GET    /reminders          列出我的提醒
 * POST   /reminders          创建提醒
 * POST   /reminders/voice    创建提醒（可选返回 TTS 音频，供前端试听）
 * DELETE /reminders/:id      取消提醒
 */

import { Hono } from "hono";
import { resolveMemoryOwnerId } from "../agent/long-term-memory.js";
import {
  cancelReminder,
  createReminder,
  getReminder,
  listReminders,
  validateReminderInput,
  type ReminderRepeat,
} from "../reminders/reminder-store.js";
import { synthesize } from "../tts/tts-service.js";
import { logger } from "../logger.js";

export const remindersRoute = new Hono();

async function ownerFromRequest(c: { req: { header(name: string): string | undefined } }): Promise<string | null> {
  return resolveMemoryOwnerId(c.req.header("X-User-Token"));
}

remindersRoute.get("/", async (c) => {
  const ownerId = await ownerFromRequest(c);
  if (!ownerId) return c.json({ error: "登录已过期" }, 401);
  const status = c.req.query("status") as "pending" | "fired" | "cancelled" | undefined;
  const reminders = await listReminders(ownerId, status ? { status } : {});
  return c.json({ reminders });
});

remindersRoute.post("/", async (c) => {
  const ownerId = await ownerFromRequest(c);
  if (!ownerId) return c.json({ error: "登录已过期" }, 401);

  const body = await c.req.json<{
    title?: unknown;
    message?: unknown;
    remindAt?: unknown;
    repeat?: unknown;
  }>().catch(() => null);
  if (!body) return c.json({ error: "请求体必须是有效 JSON" }, 400);

  const validation = validateReminderInput({
    ownerId,
    title: typeof body.title === "string" ? body.title : "",
    message: typeof body.message === "string" ? body.message : "",
    remindAt: typeof body.remindAt === "string" ? body.remindAt : "",
    repeat: (typeof body.repeat === "string" ? body.repeat : "none") as ReminderRepeat,
  });
  if (validation.error) return c.json({ error: validation.error }, 400);

  const reminder = await createReminder({
    ownerId,
    title: body.title as string,
    message: body.message as string,
    remindAt: body.remindAt as string,
    repeat: (typeof body.repeat === "string" ? body.repeat : "none") as ReminderRepeat,
  });
  logger.info("reminders", "created", { id: reminder.id, ownerId, repeat: reminder.repeat });
  return c.json({ reminder }, 201);
});

remindersRoute.get("/:id", async (c) => {
  const ownerId = await ownerFromRequest(c);
  if (!ownerId) return c.json({ error: "登录已过期" }, 401);
  const id = c.req.param("id");
  const reminder = await getReminder(ownerId, id);
  if (!reminder) return c.json({ error: "提醒不存在" }, 404);
  return c.json({ reminder });
});

remindersRoute.delete("/:id", async (c) => {
  const ownerId = await ownerFromRequest(c);
  if (!ownerId) return c.json({ error: "登录已过期" }, 401);
  const id = c.req.param("id");
  const ok = await cancelReminder(ownerId, id);
  if (!ok) return c.json({ error: "提醒不存在或已结束" }, 404);
  return c.json({ ok: true, id });
});

/** 试听：把一段文本用银狼音色合成并返回 MP3 */
remindersRoute.post("/tts-preview", async (c) => {
  const body = await c.req.json<{ text?: unknown; voice?: unknown }>().catch(() => null);
  const text = typeof body?.text === "string" ? body.text : "";
  if (!text.trim()) return c.json({ error: "文本不能为空" }, 400);
  try {
    const { buffer, contentType } = await synthesize(text.slice(0, 200));
    const ab = new ArrayBuffer(buffer.byteLength);
    new Uint8Array(ab).set(buffer);
    return new Response(ab, {
      headers: { "Content-Type": contentType, "Cache-Control": "no-store" },
    });
  } catch (err) {
    logger.error("tts", "preview failed", { error: err instanceof Error ? err.message : String(err) });
    return c.json({ error: "语音合成失败，请稍后重试" }, 502);
  }
});
