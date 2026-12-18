export type RunStopReason = "round_budget" | "tool_budget" | "timeout" | "safety";

export interface RunOutcome {
  completion: "completed" | "partial" | "blocked" | "failed";
  unmetChecks: string[];
  requiredToolFailures: string[];
  stopReason?: RunStopReason;
}

export function buildRunOutcome(input: {
  toolExecutionExpected: boolean;
  hasToolEvidence: boolean;
  requiredToolFailures?: string[];
  unmetChecks?: string[];
  stopReason?: RunStopReason;
}): RunOutcome {
  const requiredToolFailures = [...new Set(input.requiredToolFailures ?? [])];
  const unmetChecks = [...new Set(input.unmetChecks ?? [])];
  if (input.stopReason) {
    const labels: Record<RunStopReason, string> = {
      round_budget: "轮数预算已耗尽，仍有工作未完成",
      tool_budget: "总工具调用预算已耗尽，仍有工作未完成",
      timeout: "执行时间预算已耗尽，仍有工作未完成",
      safety: "安全策略阻止了本次执行",
    };
    unmetChecks.push(labels[input.stopReason]);
  }
  if (input.toolExecutionExpected && !input.hasToolEvidence) {
    unmetChecks.push("任务需要真实工具执行，但没有取得成功的工具执行证据");
  }

  let completion: RunOutcome["completion"] = "completed";
  if (input.stopReason === "safety") {
    completion = "blocked";
  } else if (input.stopReason) {
    completion = "partial";
  } else if (input.toolExecutionExpected && !input.hasToolEvidence) {
    completion = "blocked";
  } else if (requiredToolFailures.length > 0) {
    completion = input.hasToolEvidence ? "partial" : "blocked";
  }

  return {
    completion,
    unmetChecks: [...new Set(unmetChecks)],
    requiredToolFailures,
    stopReason: input.stopReason,
  };
}

export function taskStatusForOutcome(
  outcome: RunOutcome
): "done" | "partial" | "blocked" | "error" {
  switch (outcome.completion) {
    case "completed": return "done";
    case "partial": return "partial";
    case "blocked": return "blocked";
    case "failed": return "error";
  }
}

/** 所有技能共享的总调用预算； consume 返回 false 时禁止产生工具副作用。 */
export class ToolCallBudget {
  private consumed = 0;

  constructor(readonly maxCalls: number) {
    if (!Number.isInteger(maxCalls) || maxCalls <= 0) {
      throw new Error("工具调用预算必须是正整数");
    }
  }

  get used(): number {
    return this.consumed;
  }

  consume(): boolean {
    if (this.consumed >= this.maxCalls) return false;
    this.consumed += 1;
    return true;
  }
}
