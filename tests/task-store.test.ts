import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import { closePool, initDatabase, pool } from "../src/db/pool.js";
import {
  appendTaskEvent,
  createTask,
  findActiveTask,
  getTask,
  listTaskEvents,
  listTasks,
  markOrphanTasksInterrupted,
  updateTask,
} from "../src/agent/task-store.js";
import { attachTask } from "../src/agent/task-runner.js";
import { resolveRunBudgets } from "../src/agent/chat-agent.js";

const SESSION = "test-task-session";

before(async () => {
  await initDatabase();
  await pool.query("DELETE FROM agent_tasks WHERE session_id = $1", [SESSION]);
});

after(async () => {
  await pool.query("DELETE FROM agent_tasks WHERE session_id = $1", [SESSION]);
  await closePool();
});

function newTaskId(suffix: string): string {
  return `task-test-${suffix}-${Date.now()}`;
}

test("普通对话与长任务使用不同的轮数/时间预算", () => {
  const short = resolveRunBudgets(false);
  const long = resolveRunBudgets(true);
  assert.equal(short.maxRounds, 4);
  assert.equal(short.maxLocalFsCalls, 20);
  assert.ok(long.maxRounds >= 20);
  assert.ok(long.maxLocalFsCalls >= 100);
  assert.ok(long.maxDurationMs >= 10 * 60_000);
  assert.ok(long.maxRounds > short.maxRounds);
});

test("长任务预算可以用环境变量覆盖", () => {
  const previous = process.env.LONG_TASK_MAX_ROUNDS;
  process.env.LONG_TASK_MAX_ROUNDS = "7";
  try {
    assert.equal(resolveRunBudgets(true).maxRounds, 7);
  } finally {
    if (previous === undefined) delete process.env.LONG_TASK_MAX_ROUNDS;
    else process.env.LONG_TASK_MAX_ROUNDS = previous;
  }
});

test("任务可以创建、查询、列出，并识别为进行中", async () => {
  const id = newTaskId("crud");
  const task = await createTask({
    id,
    sessionId: SESSION,
    ownerId: "tester",
    message: "把整个文档库读一遍并总结",
  });
  assert.equal(task.status, "queued");
  assert.equal(task.id, id);

  const fetched = await getTask(id);
  assert.equal(fetched?.message, "把整个文档库读一遍并总结");

  const active = await findActiveTask(SESSION);
  assert.equal(active?.id, id);

  const listed = await listTasks(SESSION, 5);
  assert.ok(listed.some((item) => item.id === id));

  await updateTask(id, { status: "running", startedAt: new Date().toISOString() });
  await updateTask(id, { rounds: 3, toolCalls: 7 });
  const running = await getTask(id);
  assert.equal(running?.status, "running");
  assert.equal(running?.rounds, 3);
  assert.equal(running?.toolCalls, 7);
});

test("任务事件按序号追加与回放", async () => {
  const id = newTaskId("events");
  await createTask({ id, sessionId: SESSION, ownerId: "tester", message: "事件测试" });

  await appendTaskEvent({
    taskId: id,
    seq: 1,
    type: "step",
    name: "tool_decision",
    content: JSON.stringify({ type: "step", name: "tool_decision", content: "调用 read_file" }),
  });
  await appendTaskEvent({
    taskId: id,
    seq: 2,
    type: "delta",
    content: JSON.stringify({ type: "delta", content: "已读到第 3 章", replace: true }),
  });
  await appendTaskEvent({
    taskId: id,
    seq: 3,
    type: "done",
    content: JSON.stringify({ type: "done", content: { reply: "完成" } }),
  });

  const all = await listTaskEvents(id);
  assert.deepEqual(all.map((row) => row.seq), [1, 2, 3]);

  const tail = await listTaskEvents(id, 1);
  assert.deepEqual(tail.map((row) => row.seq), [2, 3]);
});

test("刷新后可以从数据库回放已完成任务的事件流", async () => {
  const id = newTaskId("replay");
  await createTask({ id, sessionId: SESSION, ownerId: "tester", message: "回放测试" });
  await appendTaskEvent({
    taskId: id,
    seq: 1,
    type: "step",
    name: "tool_decision",
    content: JSON.stringify({ type: "step", name: "tool_decision", content: "第 1/40 轮" }),
  });
  await appendTaskEvent({
    taskId: id,
    seq: 2,
    type: "delta",
    content: JSON.stringify({ type: "delta", content: "阶段性结论", replace: true }),
  });
  await appendTaskEvent({
    taskId: id,
    seq: 3,
    type: "done",
    content: JSON.stringify({ type: "done", content: { reply: "阶段性结论" } }),
  });
  await updateTask(id, {
    status: "done",
    reply: "阶段性结论",
    finishedAt: new Date().toISOString(),
  });

  const received: string[] = [];
  await attachTask(id, (event) => {
    received.push(event.type);
  });
  assert.deepEqual(received, ["step", "delta", "done"]);
});

test("partial 与 blocked 可以持久化为可查询的任务终态", async () => {
  const partialId = newTaskId("partial");
  const blockedId = newTaskId("blocked");
  await createTask({ id: partialId, sessionId: SESSION, ownerId: "tester", message: "预算测试" });
  await updateTask(partialId, {
    status: "partial",
    reply: "已完成一部分",
    error: "预算耗尽",
    finishedAt: new Date().toISOString(),
  });
  await createTask({ id: blockedId, sessionId: SESSION, ownerId: "tester", message: "失败测试" });
  await updateTask(blockedId, {
    status: "blocked",
    error: "必需工具未执行",
    finishedAt: new Date().toISOString(),
  });

  const savedPartial = await getTask(partialId);
  const savedBlocked = await getTask(blockedId);
  assert.equal(savedPartial?.status, "partial");
  assert.equal(savedPartial?.error, "预算耗尽");
  assert.equal(savedBlocked?.status, "blocked");
  assert.equal(savedBlocked?.error, "必需工具未执行");
});

test("服务重启后残留的 running/queued 任务会被标记为 interrupted", async () => {
  const id = newTaskId("orphan");
  await createTask({ id, sessionId: SESSION, ownerId: "tester", message: "会被中断的任务" });
  await updateTask(id, { status: "running" });

  const count = await markOrphanTasksInterrupted();
  assert.ok(count >= 1);

  const task = await getTask(id);
  assert.equal(task?.status, "interrupted");
  assert.ok(task?.finishedAt);
});

test("空闲会话没有进行中的任务", async () => {
  await pool.query("DELETE FROM agent_tasks WHERE session_id = $1", [SESSION]);
  assert.equal(await findActiveTask(SESSION), null);
});