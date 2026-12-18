import test from "node:test";
import assert from "node:assert/strict";

import {
  describeToolCall,
  extractArtifactFromToolResult,
  findRecentArtifacts,
  lastAssistantText,
  looksLikeActionFeedback,
  looksLikeProgressFollowUp,
  looksLikeUnfinishedAction,
  summarizeToolResult,
} from "../src/agent/action-context.js";

test("“不满意，字数太少了”被识别为动作反馈", () => {
  assert.equal(looksLikeActionFeedback("不满意，字数太少了"), true);
  assert.equal(looksLikeActionFeedback("看完了没"), true);
  assert.equal(looksLikeActionFeedback("帮我扩到1000字"), true);
});

test("普通闲聊与提问不会被误判为动作反馈", () => {
  assert.equal(looksLikeActionFeedback("今天天气怎么样"), false);
  assert.equal(looksLikeActionFeedback("你是谁"), false);
});

test("markdown 形式的下载链接也能解析出 URL", () => {
  const result = [
    "已写入文件成功。",
    "文件路径：D:\\tmp\\demo.docx",
    "下载链接：[demo.docx](/files/demo.docx)",
    "文件大小：123 字节。",
  ].join("\n");
  const artifact = extractArtifactFromToolResult("create_docx", result);
  assert.ok(artifact);
  assert.equal(artifact.url, "/files/demo.docx");
});

test("从 create_docx 结果中解析产物名称、路径、下载链接和大小", () => {
  const result = [
    "已写入文件成功。",
    "文件路径：D:\\my-project\\SilverWolf\\silver-wolf-agent\\data\\generated\\银狼自我介绍.docx",
    "下载链接：/files/%E9%93%85%E7%8B%B1%E4%BD%BF%E7%94%A8%E5%A4%84.docx",
    "文件大小：15234 字节。",
  ].join("\n");

  const artifact = extractArtifactFromToolResult("create_docx", result);
  assert.ok(artifact);
  assert.equal(artifact.name, "银狼自我介绍.docx");
  assert.match(artifact.path ?? "", /data\\generated/);
  assert.match(artifact.url ?? "", /^\/files\//);
  assert.equal(artifact.size, 15234);
});

test("非生成类工具不会产出 artifact", () => {
  assert.equal(extractArtifactFromToolResult("read_file", "文件内容如下…"), null);
});

test("从最近助手回复里找回产物，供“继续改”定位目标", () => {
  const messages = [
    { role: "user", content: "帮我写个文档" },
    {
      role: "assistant",
      content:
        "搞定。文件路径：D:\\my-project\\SilverWolf\\silver-wolf-agent\\data\\generated\\银狼自我介绍.docx\n下载链接：/files/银狼自我介绍.docx",
    },
  ];
  const artifacts = findRecentArtifacts(messages);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].name, "银狼自我介绍.docx");
});

test("工具调用摘要只描述动作和目标，不泄露正文", () => {
  const summary = describeToolCall("create_docx", {
    filename: "银狼自我介绍.docx",
    content: "x".repeat(3000),
  });
  assert.match(summary, /生成 Word「银狼自我介绍.docx」/);
  assert.doesNotMatch(summary, /xxxxx/);
});

test("工具结果摘要只取首行并截断", () => {
  const summary = summarizeToolResult("第一行结果\n第二行内容\n第三行内容");
  assert.match(summary, /第一行结果/);
  assert.doesNotMatch(summary, /第二行/);
});

test("进度追问（改的咋样了/到底咋样了）也会触发动作判定", () => {
  assert.equal(looksLikeActionFeedback("改的咋样了，我看看效果"), true);
  assert.equal(looksLikeActionFeedback("到底咋样了"), true);
  assert.equal(looksLikeProgressFollowUp("到底咋样了"), true);
  assert.equal(looksLikeProgressFollowUp("？"), true);
});

test("上一轮“还没改/我先把文档翻出来”被识别为未兑现动作", () => {
  assert.equal(looksLikeUnfinishedAction("还没改呢，别急。我先把原来的文档翻出来数一下字数"), true);
  assert.equal(looksLikeUnfinishedAction("没改完，正卡在数原文这一步"), true);
  assert.equal(looksLikeUnfinishedAction("改好了，新文件路径：D:\\a\\b.docx"), false);
});

test("能取到最近一条 assistant 文本", () => {
  const messages = [
    { role: "assistant", content: "上一轮承诺" },
    { role: "user", content: "到底咋样了" },
  ];
  assert.equal(lastAssistantText(messages), "上一轮承诺");
});

test("产物消息被 20 条闲聊顶出窗口后仍能找回", () => {
  const messages = [
    {
      role: "assistant",
      content:
        "搞定。文件路径：D:\\my-project\\SilverWolf\\silver-wolf-agent\\data\\generated\\银狼自我介绍.docx",
    },
    ...Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `闲聊 ${i}` })),
  ];
  const artifacts = findRecentArtifacts(messages);
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0].name, "银狼自我介绍.docx");
});

test("多个产物时优先返回最新的", () => {
  const messages = [
    { role: "assistant", content: "文件路径：C:\\old\\旧文档.docx" },
    { role: "user", content: "再写一个" },
    { role: "assistant", content: "文件路径：C:\\new\\新文档.docx" },
  ];
  const artifacts = findRecentArtifacts(messages);
  assert.equal(artifacts[0].name, "新文档.docx");
  assert.equal(artifacts[1].name, "旧文档.docx");
});
