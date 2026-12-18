/**
 * 事件流 API —— GET /events （SSE 长连接）
 *
 * 前端通过 fetch + ReadableStream 保持长连接（与 /chat/stream 同一消费方式），
 * 服务端推送：
 *  - reminder  主动提醒到期
 *  - greeting  早晚主动问候
 *  - ping      心跳（占位，防止中间层空闲断开）
 */

import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { resolveMemoryOwnerId } from "../agent/long-term-memory.js";
import { registerClient } from "../events/event-bus.js";
import { logger } from "../logger.js";

export const eventsRoute = new Hono();

eventsRoute.get("/", async (c) => {
  const ownerId =
    (await resolveMemoryOwnerId(c.req.header("X-User-Token"))) ?? "local-default";

  return streamSSE(c, async (stream) => {
    const { cleanup } = registerClient(ownerId, stream);
    logger.debug("events", "sse connected", { ownerId });

    try {
      // 保持连接：写心跳（30s），客户端断开时 writeSSE 抛错退出
      while (true) {
        await stream.writeSSE({
          event: "ping",
          data: JSON.stringify({ type: "ping", ts: Date.now() }),
        });
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      }
    } catch {
      // 连接断开，正常退出
    } finally {
      cleanup();
      logger.debug("events", "sse disconnected", { ownerId });
    }
  });
});
