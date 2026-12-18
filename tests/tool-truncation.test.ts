import test from "node:test";
import assert from "node:assert/strict";

import { TOOL_ARGS_TRUNCATED_PROMPT } from "../src/agent/chat-agent.js";
import { SKILL_TOOLS } from "../src/tools/skill-executor.js";

function toolDescription(name: string): string {
  const tool = SKILL_TOOLS.find((item) => item.function.name === name);
  assert.ok(tool, `缺少工具 ${name}`);
  return tool.function.description ?? "";
}

test("内容类技能的工具描述里写明了单次体积上限", () => {
  // 长内容一次性塞进参数会被 max_tokens 截断，描述里必须先劝住模型
  assert.match(toolDescription("create_docx"), /2000 字/);
  assert.match(toolDescription("create_pdf"), /2000 字/);
  assert.match(toolDescription("write_markdown"), /2000 字/);
  assert.match(toolDescription("create_pptx"), /12 页/);
});

test("参数截断后的纠正指令要求拆分而不是原样重试", () => {
  assert.match(TOOL_ARGS_TRUNCATED_PROMPT, /2000 字/);
  assert.match(TOOL_ARGS_TRUNCATED_PROMPT, /拆成多次工具调用/);
  assert.match(TOOL_ARGS_TRUNCATED_PROMPT, /完整、可解析的 JSON/);
  assert.match(TOOL_ARGS_TRUNCATED_PROMPT, /不要原样重发/);
});

test("工具参数里保留 content 字段说明（避免 schema 漂移）", () => {
  const docx = SKILL_TOOLS.find((item) => item.function.name === "create_docx");
  const properties = docx?.function.parameters as { properties?: Record<string, { description?: string }> };
  assert.ok(properties?.properties?.content);
  assert.match(properties.properties.content.description ?? "", /2000 字/);
});