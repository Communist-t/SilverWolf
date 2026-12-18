/**
 * 长任务接口
 *
 * POST /chat/tasks              创建任务（后台跑，立即返回 taskId）
 * GET  /chat/tasks?sessionId=   列出会话最近的任务
 * GET  /chat/tasks/active       该会话正在跑的任务（前端刷新后用它重新挂载）
 * GET  /chat/tasks/:id          任务详情
 * GET  /chat/tasks/:id/stream   SSE 订阅（先回放历史事件，再持续推送）
 * POST /chat/tasks/:id/cancel   取消
 * POST /chat/tasks/:id/resume   续跑
 */

import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { logger } from "../logger.js";
import { resolveMemoryOwnerId } from "../agent/long-term-memory.js";
import { findActiveTask, getTask, listTasks } from "../agent/task-store.js";
import {
  attachTask,
  cancelTask,
  isTaskRunning,
  getTaskRunnerStats,
  resumeTask,
  startTask,
  TaskBusyError,
} from "../agent/task-runner.js";
import type { ChatEvent } from "../agent/chat-agent.js";
import { getSession } from "../db/conversation-store.js";
import { DEFAULT_OWNER_ID, ownsSession } from "../agent/session-access.js";
import { validateAttachments, validateChatInput } from "./chat.js";

export const chatTasksRoute = new Hono();

const TERMINAL_STATUSES = new Set(["done", "partial", "blocked", "error", "cancelled", "interrupted"]);

async function resolveOwner(c: { req: { header(name: string): string | undefined } }): Promise<string> {
  return (await resolveMemoryOwnerId(c.req.header("X-User-Token"))) ?? DEFAULT_OWNER_ID;
}

chatTasksRoute.post("/", async (c) => {
  const body = await c.req
    .json<{
      message: string;
      sessionId?: string;
      attachments?: unknown;
      emotion?: { emotion: string; intensity: number } | null;
    }>()
    .catch(() => null);
  if (!body) return c.json({ error: "请求体必须是有效 JSON" }, 400);

  const sessionId = body.sessionId ?? "default";
  const validationError = validateChatInput(body.message, sessionId);
  if (validationError) return c.json({ error: validationError.error }, validationError.status as 400);

  const attachmentError = validateAttachments(body.attachments);
  if (attachmentError) {
    return c.json({ error: attachmentError.error }, attachmentError.status as 400);
  }

  const ownerId = (await resolveMemoryOwnerId(c.req.header("X-User-Token"))) ?? DEFAULT_OWNER_ID;
  if (!(await ownsSession(sessionId, ownerId))) {
    return c.json({ error: "无权访问该会话" }, 403);
  }

  try {
    const task = await startTask({
      sessionId,
      ownerId,
      message: body.message,
      attachments: body.attachments as never,
      emotion: body.emotion ?? null,
    });
    logger.info("task", "task created", {
      taskId: task.id,
      sessionId,
      messageLength: body.message.length,
    });
    return c.json({ taskId: task.id, status: task.status }, 202);
  } catch (error) {
    if (error instanceof TaskBusyError) {
      return c.json({ error: "该会话已有正在运行的任务", taskId: error.taskId }, 409);
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.error("task", "create task failed", { sessionId, error: message });
    return c.json({ error: message }, 500);
  }
});

chatTasksRoute.get("/", async (c) => {
  const sessionId = c.req.query("sessionId");
  if (!sessionId) return c.json({ error: "缺少 sessionId" }, 400);
  if (!(await ownsSession(sessionId, await resolveOwner(c)))) {
    return c.json({ error: "无权访问该会话的任务" }, 403);
  }
  const tasks = await listTasks(sessionId, Number(c.req.query("limit") ?? 20));
  return c.json({ tasks });
});

chatTasksRoute.get("/active", async (c) => {
  const sessionId = c.req.query("sessionId");
  if (!sessionId) return c.json({ error: "缺少 sessionId" }, 400);
  if (!(await ownsSession(sessionId, await resolveOwner(c)))) {
    return c.json({ error: "无权访问该会话的任务" }, 403);
  }
  const task = await findActiveTask(sessionId);
  return c.json({ task, runner: getTaskRunnerStats() });
});

chatTasksRoute.get("/:id", async (c) => {
  const task = await getTask(c.req.param("id"));
  if (!task) return c.json({ error: "任务不存在" }, 404);
  if (!(await ownsSession(task.sessionId, await resolveOwner(c)))) {
    return c.json({ error: "无权访问该任务" }, 403);
  }
  return c.json({ task, runner: getTaskRunnerStats() });
});

chatTasksRoute.get("/:id/stream", async (c) => {
  const taskId = c.req.param("id");
  const task = await getTask(taskId);
  if (!task) return c.json({ error: "任务不存在" }, 404);
  if (!(await ownsSession(task.sessionId, await resolveOwner(c)))) {
    return c.json({ error: "无权访问该任务" }, 403);
  }

  return streamSSE(c, async (stream) => {
    let chain = Promise.resolve();
    let sawTerminal = false;
    let finishStream: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      finishStream = resolve;
    });

    const write = (event: ChatEvent) => {
      chain = chain
        .then(async () => {
          await stream.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
        })
        .catch(() => undefined);
      if (event.type === "done" || (event.type === "error" && event.fatal !== false)) {
        sawTerminal = true;
        chain = chain.then(() => finishStream());
      }
    };

    // 先注册断开监听与心跳，再做（可能很慢的）历史回放：
    // 否则客户端在回放期间离开时 abort 早已触发，监听器永远不会被调用，订阅和定时器就泄漏了。
    const onAbort = () => finishStream();
    c.req.raw.signal.addEventListener("abort", onAbort);
    if (c.req.raw.signal.aborted) finishStream();

    const heartbeat = setInterval(() => {
      chain = chain
        .then(async () => {
          await stream.write(": heartbeat\n\n");
        })
        .catch(() => undefined);
    }, 15_000);

    let unsubscribe: () => void;
    try {
      unsubscribe = await attachTask(taskId, write);
    } catch (error) {
      logger.warn("task", "attach failed", {
        taskId,
        error: error instanceof Error ? error.message : String(error),
      });
      write({ type: "error", content: "任务事件流不可用" });
      unsubscribe = () => undefined;
    }

    // 任务已经结束但没有终态事件（例如服务重启导致 interrupted）：补一条并收尾
    const latest = await getTask(taskId);
    const stuckRunning = latest?.status === "running" && !isTaskRunning(taskId);
    if (stuckRunning) {
      // 库里 running 但没有 runner：说明收尾写库失败过，标记中断让玩家可以续跑
      logger.warn("task", "task stuck in running without runner, marking interrupted", { taskId });
    }
    if (latest && (TERMINAL_STATUSES.has(latest.status) || stuckRunning) && !sawTerminal) {
      chain = chain.then(() =>
        stream
          .writeSSE({
            event: "error",
            data: JSON.stringify({
              type: "error",
              fatal: true,
              content:
                latest.status === "interrupted" || stuckRunning
                  ? "任务因服务重启被中断，可以点击「继续」接着跑"
                  : "任务已结束",
            } satisfies ChatEvent),
          })
          .catch(() => undefined)
      );
      chain = chain.then(() => finishStream());
    }

    try {
      await finished;
      await chain;
    } finally {
      clearInterval(heartbeat);
      c.req.raw.signal.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  });
});

chatTasksRoute.post("/:id/cancel", async (c) => {
  const taskId = c.req.param("id");
  const existing = await getTask(taskId);
  if (!existing) return c.json({ ok: false, error: "任务不存在或已结束" }, 404);
  if (!(await ownsSession(existing.sessionId, await resolveOwner(c)))) {
    return c.json({ error: "无权操作该任务" }, 403);
  }
  const ok = await cancelTask(taskId);
  if (!ok) return c.json({ ok: false, error: "任务不存在或已结束" }, 404);
  logger.info("task", "task cancel requested", { taskId });
  return c.json({ ok: true });
});

chatTasksRoute.post("/:id/resume", async (c) => {
  const taskId = c.req.param("id");
  try {
    const existing = await getTask(taskId);
    if (!existing) return c.json({ error: "任务不存在" }, 404);
    if (!(await ownsSession(existing.sessionId, await resolveOwner(c)))) {
      return c.json({ error: "无权操作该任务" }, 403);
    }
    const task = await resumeTask(taskId);
    if (!task) return c.json({ error: "任务不存在" }, 404);
    logger.info("task", "task resumed", { taskId, newTaskId: task.id });
    return c.json({ taskId: task.id, status: task.status }, 202);
  } catch (error) {
    if (error instanceof TaskBusyError) {
      return c.json({ error: "该会话已有正在运行的任务", taskId: error.taskId }, 409);
    }
    const message = error instanceof Error ? error.message : String(error);
    return c.json({ error: message }, 500);
  }
});