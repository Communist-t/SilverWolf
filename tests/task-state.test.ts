import { test } from "node:test";
import assert from "node:assert/strict";

import {
  clearPendingLocalTask,
  expirePendingTask,
  findLocalPathInMessages,
  findLocalPathInText,
  getPendingLocalTask,
  isProgressFollowUp,
  looksLikeActionPromise,
  looksLikeProgressClaim,
  noteLocalFsUse,
  noteMentionedPath,
  PENDING_TASK_TURNS,
  resetTaskState,
} from "../src/agent/task-state.js";
import { decideTools } from "../src/tools/tool-router.js";

const SESSION = "session-test-1";

test("noteLocalFsUse 记录路径并维持保活轮数", () => {
  resetTaskState();
  noteLocalFsUse(SESSION, "list_dir", "D:\\docs\\notes");

  const task = getPendingLocalTask(SESSION);
  assert.ok(task);
  assert.deepEqual(task.paths, ["D:\\docs\\notes"]);
  assert.equal(task.lastTool, "list_dir");
  assert.equal(task.turnsLeft, PENDING_TASK_TURNS);
});

test("多次调用时新路径在前，重复路径不重复记录", () => {
  resetTaskState();
  noteLocalFsUse(SESSION, "list_dir", "D:\\docs\\a");
  noteLocalFsUse(SESSION, "read_file", "D:\\docs\\b");
  noteLocalFsUse(SESSION, "read_file", "D:\\docs\\a\\");

  const task = getPendingLocalTask(SESSION);
  assert.ok(task);
  assert.deepEqual(task.paths, ["D:\\docs\\b", "D:\\docs\\a"]);
  assert.equal(task.lastTool, "read_file");
});

test("expirePendingTask 逐轮递减，用完后任务过期", () => {
  resetTaskState();
  noteLocalFsUse(SESSION, "read_file", "D:\\docs\\a");

  for (let index = 1; index < PENDING_TASK_TURNS; index += 1) {
    expirePendingTask(SESSION);
    assert.equal(getPendingLocalTask(SESSION)?.turnsLeft, PENDING_TASK_TURNS - index);
  }
  expirePendingTask(SESSION);
  assert.equal(getPendingLocalTask(SESSION), undefined);
});

test("noteMentionedPath 让提及过的路径也能续命", () => {
  resetTaskState();
  noteMentionedPath(SESSION, "D:\\docs\\only-mention");
  assert.equal(getPendingLocalTask(SESSION)?.paths[0], "D:\\docs\\only-mention");

  expirePendingTask(SESSION);
  noteMentionedPath(SESSION, "D:\\docs\\only-mention");
  assert.equal(getPendingLocalTask(SESSION)?.turnsLeft, PENDING_TASK_TURNS);
});

test("clearPendingLocalTask 清理会话状态", () => {
  resetTaskState();
  noteLocalFsUse(SESSION, "read_file", "D:\\docs\\a");
  clearPendingLocalTask(SESSION);
  assert.equal(getPendingLocalTask(SESSION), undefined);
});

test("findLocalPathInText 识别盘符路径并去掉尾部分隔符", () => {
  assert.equal(
    findLocalPathInText("D:\\copyofthefile\\claude-code-deep-dive-main 这个文件夹下面有什么"),
    "D:\\copyofthefile\\claude-code-deep-dive-main"
  );
  assert.equal(findLocalPathInText("看下 C:/docs/readme.md，谢谢"), "C:/docs/readme.md");
  assert.equal(findLocalPathInText("没有路径的一句话"), undefined);
  assert.equal(findLocalPathInText(""), undefined);
});

test("findLocalPathInMessages 从最近的消息往前找", () => {
  const messages = ["D:\\old\\path", "无关的话", "D:\\new\\path"];
  assert.equal(findLocalPathInMessages(messages), "D:\\new\\path");
  assert.equal(findLocalPathInMessages([]), undefined);
});

test("looksLikeActionPromise 识别空头承诺", () => {
  assert.equal(looksLikeActionPromise("让我先把这堆文件翻出来看看，再给你划重点。"), true);
  assert.equal(looksLikeActionPromise("刚开扫，文件我还在一篇篇翻，没这么快出重点。"), true);
  assert.equal(looksLikeActionPromise("稍等，我这就去查一下。"), true);
  assert.equal(looksLikeActionPromise("我先说结论：这个方案不行。"), false);
  assert.equal(looksLikeActionPromise("这个函数返回 1。"), false);
  assert.equal(looksLikeActionPromise(""), false);
});

test("looksLikeProgressClaim 识别虚报进度", () => {
  assert.equal(looksLikeProgressClaim("已经翻了 20 篇了，快读完了。"), true);
  assert.equal(looksLikeProgressClaim("正在整理目录结构"), true);
  assert.equal(looksLikeProgressClaim("这里是重点：三层预算控制"), false);
});

test("isProgressFollowUp 识别追问进度", () => {
  assert.equal(isProgressFollowUp("进行的怎么样了"), true);
  assert.equal(isProgressFollowUp("大概多久能给我一个结果"), true);
  assert.equal(isProgressFollowUp("弄好了吗"), true);
  assert.equal(isProgressFollowUp("继续"), true);
  assert.equal(isProgressFollowUp("帮我查一下明天杭州天气"), false);
  assert.equal(isProgressFollowUp("画个重点"), false);
});

test("decideTools 不再把追问进度当成联网搜索", () => {
  const progress = decideTools("大概多久能给我一个结果");
  assert.equal(progress.useWebSearch, false);
  assert.equal(progress.reason, "progress-follow-up");

  const status = decideTools("进行的怎么样了");
  assert.equal(status.useWebSearch, false);
  assert.equal(status.reason, "progress-follow-up");

  const realSearch = decideTools("帮我查一下最新的显卡价格");
  assert.equal(realSearch.useWebSearch, true);
});

test("新闻话题里的「继续」仍然联网，不被进度追问误伤", () => {
  const decision = decideTools("继续", {
    topic: "news",
    searchHints: ["今日 AI 新闻"],
  });
  assert.equal(decision.useWebSearch, true);
  assert.equal(decision.reason, "news-context-follow-up");

  const plain = decideTools("继续");
  assert.equal(plain.useWebSearch, false);
});