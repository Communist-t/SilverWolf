import test from "node:test";
import assert from "node:assert/strict";

import {
  buildRunOutcome,
  taskStatusForOutcome,
  ToolCallBudget,
} from "../src/agent/run-control.js";
import { resolveRunBudgets } from "../src/agent/chat-agent.js";

test("全部执行成功才映射为 done", () => {
  const outcome = buildRunOutcome({
    toolExecutionExpected: true,
    hasToolEvidence: true,
  });
  assert.equal(outcome.completion, "completed");
  assert.equal(taskStatusForOutcome(outcome), "done");
});

test("轮数或时间预算耗尽只能部分完成，不能伪装为 done", () => {
  for (const stopReason of ["round_budget", "tool_budget", "timeout"] as const) {
    const outcome = buildRunOutcome({
      toolExecutionExpected: true,
      hasToolEvidence: true,
      stopReason,
    });
    assert.equal(outcome.completion, "partial");
    assert.equal(taskStatusForOutcome(outcome), "partial");
    assert.ok(outcome.unmetChecks.length > 0);
  }
});

test("工具决策失败且没有执行证据时进入 blocked", () => {
  const outcome = buildRunOutcome({
    toolExecutionExpected: true,
    hasToolEvidence: false,
    requiredToolFailures: ["工具决策失败：模型不可用"],
  });
  assert.equal(outcome.completion, "blocked");
  assert.equal(taskStatusForOutcome(outcome), "blocked");
});

test("部分工具成功但仍有未解决失败时进入 partial", () => {
  const outcome = buildRunOutcome({
    toolExecutionExpected: true,
    hasToolEvidence: true,
    requiredToolFailures: ["write_markdown：目标目录被拒绝"],
  });
  assert.equal(outcome.completion, "partial");
  assert.equal(taskStatusForOutcome(outcome), "partial");
});

test("普通问答没有工具调用也不误判为阻塞", () => {
  const outcome = buildRunOutcome({
    toolExecutionExpected: false,
    hasToolEvidence: false,
  });
  assert.equal(outcome.completion, "completed");
  assert.equal(taskStatusForOutcome(outcome), "done");
});

test("总工具预算在达到上限后拒绝后续副作用", () => {
  const budget = new ToolCallBudget(2);
  assert.equal(budget.consume(), true);
  assert.equal(budget.consume(), true);
  assert.equal(budget.used, 2);
  assert.equal(budget.consume(), false);
  assert.equal(budget.used, 2);
});

test("长任务总工具预算可独立配置", () => {
  const previous = process.env.LONG_TASK_MAX_TOTAL_TOOL_CALLS;
  process.env.LONG_TASK_MAX_TOTAL_TOOL_CALLS = "7";
  try {
    const budgets = resolveRunBudgets(true);
    assert.equal(budgets.maxToolCalls, 7);
    assert.ok(budgets.maxLocalFsCalls > 0);
  } finally {
    if (previous === undefined) delete process.env.LONG_TASK_MAX_TOTAL_TOOL_CALLS;
    else process.env.LONG_TASK_MAX_TOTAL_TOOL_CALLS = previous;
  }
});
