/**
 * 长任务运行器
 *
 * 与普通对话的区别：
 * - 任务在后台跑，HTTP 请求只负责创建和订阅，页面关掉也不会中止；
 * - 轮数 / 工具调用 / 时长预算更大（默认 40 轮、200 次文件调用、25 分钟）；
 * - 事件流实时写库，刷新页面可以重新挂上 SSE，看到已完成的步骤和正文；
 * - 支持取消与「续跑」（中断/超时后接着干）。
 */

import { randomUUID } from "node:crypto";
import { logger } from "../logger.js";
import { sendMessageCore, resolveRunBudgets, type ChatEvent, type SendMessageCoreOptions } from "./chat-agent.js";
import {
  appendTaskEvent,
  createTask,
  findActiveTask,
  getTask,
  listTaskEvents,
  updateTask,
  type AgentTask,
  type AgentTaskStatus,
} from "./task-store.js";
import { taskStatusForOutcome } from "./run-control.js";

/** 同一会话已有任务在跑时抛出，路由层转成 409 */
export class TaskBusyError extends Error {
  constructor(public readonly taskId: string) {
    super("该会话已有正在运行的任务");
    this.name = "TaskBusyError";
  }
}

export interface StartTaskInput {
  sessionId: string;
  ownerId: string;
  message: string;
  attachments?: SendMessageCoreOptions["attachments"];
  emotion?: { emotion: string; intensity: number } | null;
  parentTaskId?: string | null;
  resumeContext?: string;
}

interface Runner {
  taskId: string;
  controller: AbortController;
  subscribers: Set<(event: ChatEvent) => void>;
  log: Array<{ seq: number; event: ChatEvent }>;
  seq: number;
  reply: string;
  rounds: number;
  toolCalls: number;
  startedAt: number;
  lastCheckpointAt: number;
  persist: Promise<void>;
  cancelled: boolean;
  shutdown: boolean;
}

/** 同时运行的任务数，默认 2；超出的排队 */
function maxConcurrentTasks(): number {
  const raw = Number(process.env.LONG_TASK_CONCURRENCY);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 2;
}

const MAX_LOG_EVENTS = 4000;
const DELTA_CHECKPOINT_MS = 1000;

const active = new Map<string, Runner>();
const queue: Array<{ input: StartTaskInput; taskId: string }> = [];
/** 排队中的任务：先挂上订阅，等 runner 起来再转交，避免前端连了个空流 */
const pendingSubscribers = new Map<string, Set<(event: ChatEvent) => void>>();
/** 按会话串行化「查重 + 建任务」，避免并发请求给同一会话建两个任务 */
const sessionLocks = new Map<string, Promise<unknown>>();

async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const previous = sessionLocks.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  sessionLocks.set(sessionId, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(sessionId) === tail) sessionLocks.delete(sessionId);
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type TaskPatch = Parameters<typeof updateTask>[1];

/**
 * 收尾写库失败会让任务永久卡在 running，从而把这个会话以后所有的发送都挡在 409 上。
 * 所以这里先重试，再退到后台继续补写。
 */
async function updateTaskWithRetry(taskId: string, patch: TaskPatch, attempts = 3): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await updateTask(taskId, patch);
      return;
    } catch (error) {
      lastError = error;
      logger.warn("task", "updateTask failed, retrying", {
        taskId,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      await delay(200 * attempt);
    }
  }
  logger.error("task", "updateTask keeps failing, scheduling background finalize", {
    taskId,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });
  void finalizeInBackground(taskId, patch);
}

async function finalizeInBackground(taskId: string, patch: TaskPatch): Promise<void> {
  for (let attempt = 1; attempt <= 24; attempt += 1) {
    await delay(5_000);
    try {
      await updateTask(taskId, patch);
      logger.warn("task", "background finalize succeeded", { taskId, attempt });
      return;
    } catch {
      // 继续等，覆盖一次数据库抖动/重启
    }
  }
  logger.error("task", "background finalize gave up, task stays unfinished", { taskId });
}

function safeSend(send: (event: ChatEvent) => void, event: ChatEvent): void {
  try {
    send(event);
  } catch (error) {
    logger.debug("task", "subscriber send failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 记录事件：分配序号、写内存日志、落库（串行保证顺序）、广播 */
function pushEvent(runner: Runner, event: ChatEvent): void {
  runner.seq += 1;
  const seq = runner.seq;
  runner.log.push({ seq, event });
  if (runner.log.length > MAX_LOG_EVENTS) {
    runner.log.splice(0, runner.log.length - MAX_LOG_EVENTS);
  }
  const content = JSON.stringify(event);
  runner.persist = runner.persist
    .then(() =>
      appendTaskEvent({
        taskId: runner.taskId,
        seq,
        type: event.type,
        name: event.type === "step" ? event.name : null,
        content,
      })
    )
    .catch((error) => {
      logger.warn("task", "persist event failed", {
        taskId: runner.taskId,
        error: error instanceof Error ? error.message : String(error),
      });
    });

  for (const subscriber of [...runner.subscribers]) {
    safeSend(subscriber, event);
  }
}

function handleEvent(runner: Runner, event: ChatEvent): void {
  if (event.type === "delta") {
    runner.reply += event.content;
    // 增量只广播不逐条落库，按秒打检查点（重连时用 replace 覆盖全文）
    for (const subscriber of [...runner.subscribers]) {
      safeSend(subscriber, event);
    }
    const now = Date.now();
    if (now - runner.lastCheckpointAt >= DELTA_CHECKPOINT_MS && runner.reply) {
      runner.lastCheckpointAt = now;
      pushEvent(runner, { type: "delta", content: runner.reply, replace: true });
    }
    return;
  }

  if (event.type === "task_metrics") {
    runner.rounds = event.content.rounds;
    runner.toolCalls = event.content.toolCalls;
    void updateTask(runner.taskId, {
      rounds: runner.rounds,
      toolCalls: runner.toolCalls,
    }).catch(() => undefined);
  }

  pushEvent(runner, event);
}

async function finish(
  runner: Runner,
  status: Exclude<AgentTaskStatus, "queued" | "running">,
  errorMessage?: string
): Promise<void> {
  if (runner.reply) {
    pushEvent(runner, { type: "delta", content: runner.reply, replace: true });
  }
  if (status === "cancelled") {
    pushEvent(runner, { type: "error", fatal: true, content: "任务已取消（已完成的部分保留在对话里）" });
  } else if (status === "interrupted") {
    // 没有终态事件的话，SSE 会一直挂着等，进程关闭也就永远等不到 server.close 回调
    pushEvent(runner, {
      type: "error",
      fatal: true,
      content: "任务因服务重启被中断，可以点击「继续」接着跑",
    });
  } else if (status === "error" && errorMessage) {
    pushEvent(runner, { type: "error", fatal: true, content: errorMessage });
  }

  try {
    await runner.persist;
    await updateTaskWithRetry(runner.taskId, {
      status,
      reply: runner.reply || null,
      error: errorMessage ?? null,
      rounds: runner.rounds,
      toolCalls: runner.toolCalls,
      finishedAt: nowIso(),
    });
  } catch (error) {
    logger.error("task", "finalize task failed", {
      taskId: runner.taskId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  logger.info("task", "task finished", {
    taskId: runner.taskId,
    status,
    rounds: runner.rounds,
    toolCalls: runner.toolCalls,
    durationMs: Date.now() - runner.startedAt,
    replyLength: runner.reply.length,
  });
  logger.audit("task", "task.finished", {
    taskId: runner.taskId,
    status,
    rounds: runner.rounds,
    toolCalls: runner.toolCalls,
    durationMs: Date.now() - runner.startedAt,
    hasError: Boolean(errorMessage),
  });
}

async function runTask(input: StartTaskInput, taskId: string): Promise<void> {
  const runner: Runner = {
    taskId,
    controller: new AbortController(),
    subscribers: new Set(),
    log: [],
    seq: 0,
    reply: "",
    rounds: 0,
    toolCalls: 0,
    startedAt: Date.now(),
    lastCheckpointAt: 0,
    persist: Promise.resolve(),
    cancelled: false,
    shutdown: false,
  };
  active.set(taskId, runner);

  // 排队期间就已经挂上来的订阅者，转交给正式 runner
  const waiting = pendingSubscribers.get(taskId);
  if (waiting) {
    for (const subscriber of waiting) {
      runner.subscribers.add(subscriber);
    }
    pendingSubscribers.delete(taskId);
  }

  logger.info("task", "task started", {
    taskId,
    sessionId: input.sessionId,
    messageLength: input.message.length,
    resume: Boolean(input.resumeContext),
  });

  try {
    await updateTask(taskId, { status: "running", startedAt: nowIso() });
    pushEvent(runner, {
      type: "step",
      name: "input",
      content: "长任务已启动，将在后台持续执行（可以离开页面，回来还能看到进度）",
    });

    const result = await sendMessageCore({
      message: input.message,
      sessionId: input.sessionId,
      stream: true,
      requestId: `task-${taskId}`,
      memoryOwnerId: input.ownerId,
      attachments: input.attachments,
      emotion: input.emotion ?? null,
      longRun: true,
      resumeContext: input.resumeContext,
      signal: runner.controller.signal,
      onEvent: (event) => handleEvent(runner, event),
    });

    if (result?.reply) {
      runner.reply = result.reply;
    }
    const outcomeStatus = taskStatusForOutcome(result.outcome);
    const outcomeError = outcomeStatus === "done"
      ? undefined
      : [...result.outcome.unmetChecks, ...result.outcome.requiredToolFailures].join("；") ||
        `任务终态：${outcomeStatus}`;
    // 玩家在收尾阶段点了取消时优先记为 cancelled；否则严格按验收结果落终态。
    await finish(
      runner,
      runner.cancelled ? "cancelled" : outcomeStatus,
      outcomeError
    );
  } catch (error) {
    const aborted = runner.controller.signal.aborted;
    if (aborted) {
      await finish(runner, runner.shutdown ? "interrupted" : "cancelled");
    } else if (
      (error instanceof Error && error.name === "TimeoutError") ||
      Date.now() - runner.startedAt >= resolveRunBudgets(true).maxDurationMs
    ) {
      const message = "任务已达到执行时间预算，已保留部分产出，可续跑未完成项";
      logger.warn("task", "task deadline exceeded", { taskId });
      pushEvent(runner, { type: "error", fatal: true, content: message });
      await finish(runner, "partial", message);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("task", "task failed", { taskId, error: message });
      await finish(runner, "error", message);
    }
  } finally {
    active.delete(taskId);
    pumpQueue();
  }
}

function pumpQueue(): void {
  while (active.size < maxConcurrentTasks() && queue.length > 0) {
    const item = queue.shift()!;
    void runTask(item.input, item.taskId);
  }
}

/** 创建并排队一个长任务；同一会话已有任务时抛 TaskBusyError */
export async function startTask(input: StartTaskInput): Promise<AgentTask> {
  // findActiveTask + createTask 之间有 await，并发请求（双击发送/重试）会各建一行，
  // 所以按会话串行化这一段。
  return withSessionLock(input.sessionId, async () => {
    const existing = await findActiveTask(input.sessionId);
    if (existing) {
      throw new TaskBusyError(existing.id);
    }
    const taskId = `task-${randomUUID()}`;
    const task = await createTask({
      id: taskId,
      sessionId: input.sessionId,
      ownerId: input.ownerId,
      message: input.message,
      parentTaskId: input.parentTaskId ?? null,
    });
    queue.push({ input, taskId });
    pumpQueue();
    return task;
  });
}

/** 挂上一个任务的事件流：内存里有 runner 就回放内存日志并订阅，否则从库里回放 */
export async function attachTask(
  taskId: string,
  send: (event: ChatEvent) => void
): Promise<() => void> {
  const runner = active.get(taskId);
  if (runner) {
    for (const entry of [...runner.log]) {
      send(entry.event);
    }
    if (runner.reply) {
      send({ type: "delta", content: runner.reply, replace: true });
    }
    const subscriber = (event: ChatEvent) => send(event);
    runner.subscribers.add(subscriber);
    return () => {
      runner.subscribers.delete(subscriber);
    };
  }

  const events = await listTaskEvents(taskId, 0, MAX_LOG_EVENTS);
  for (const row of events) {
    try {
      send(JSON.parse(row.content) as ChatEvent);
    } catch {
      // 忽略损坏的历史事件
    }
  }

  // runner 可能在这几个 await 之间被 pumpQueue 拉起：先登记 pending，再复查一次，
  // 避免订阅落在"空表"里永远收不到后续事件（queued → running 的窗口）。
  const set = pendingSubscribers.get(taskId) ?? new Set<(event: ChatEvent) => void>();
  set.add(send);
  pendingSubscribers.set(taskId, set);
  const detach = () => {
    set.delete(send);
    if (set.size === 0) pendingSubscribers.delete(taskId);
  };

  const started = active.get(taskId);
  if (started) {
    detach();
    if (started.reply) {
      send({ type: "delta", content: started.reply, replace: true });
    }
    const subscriber = (event: ChatEvent) => send(event);
    started.subscribers.add(subscriber);
    return () => {
      started.subscribers.delete(subscriber);
    };
  }

  const task = await getTask(taskId);
  // 已经结束的任务不会再有人消费订阅，交回调用方（路由层会补终态事件）
  if (!task || task.status !== "queued") {
    detach();
  }
  return detach;
}

/** 取消任务：运行中的中止，排队中的直接标记取消 */
export async function cancelTask(taskId: string): Promise<boolean> {
  const runner = active.get(taskId);
  if (runner) {
    runner.cancelled = true;
    await updateTask(taskId, { cancelRequested: true }).catch(() => undefined);
    runner.controller.abort(new Error("玩家已取消任务"));
    return true;
  }

  const index = queue.findIndex((item) => item.taskId === taskId);
  if (index >= 0) {
    queue.splice(index, 1);
    const waiting = pendingSubscribers.get(taskId);
    if (waiting) {
      for (const subscriber of waiting) {
        safeSend(subscriber, { type: "error", content: "任务已取消" });
      }
      pendingSubscribers.delete(taskId);
    }
    await updateTask(taskId, {
      status: "cancelled",
      cancelRequested: true,
      finishedAt: nowIso(),
    }).catch(() => undefined);
    return true;
  }
  return false;
}

/** 续跑：把上一轮的状态和产出带进新任务 */
export async function resumeTask(taskId: string): Promise<AgentTask | null> {
  const task = await getTask(taskId);
  if (!task) return null;

  const events = await listTaskEvents(taskId, 0, 500);
  const steps = events
    .filter((row) => row.type === "step")
    .map((row) => {
      try {
        const payload = JSON.parse(row.content) as { content?: string };
        return `- ${payload.content ?? ""}`;
      } catch {
        return "";
      }
    })
    .filter(Boolean)
    .slice(-8)
    .join("\n");

  const resumeContext = [
    `上一轮任务状态：${task.status}`,
    `已执行步骤：`,
    steps || "（无）",
    `上一轮已产出：`,
    task.reply?.slice(0, 4000) || "（无）",
  ].join("\n");

  return startTask({
    sessionId: task.sessionId,
    ownerId: task.ownerId,
    message: task.message,
    parentTaskId: task.id,
    resumeContext,
  });
}

export function isTaskRunning(taskId: string): boolean {
  return active.has(taskId);
}

/** 进程关闭时调用：中止全部任务并标记为 interrupted */
export function abortAllTasks(reason = "服务正在关闭"): number {
  let count = 0;
  for (const runner of active.values()) {
    runner.shutdown = true;
    runner.controller.abort(new Error(reason));
    count += 1;
  }
  return count;
}

export function getTaskRunnerStats(): { active: number; queued: number; maxConcurrent: number } {
  return { active: active.size, queued: queue.length, maxConcurrent: maxConcurrentTasks() };
}