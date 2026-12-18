/**
 * 会话级「进行中任务」状态
 *
 * 背景：function calling 只在当前玩家消息命中关键词时才开放（见 chat-agent
 * 的 mayInvokeSkill）。于是出现这类问题：
 *
 *   玩家：D:\docs\xxx 这个文件夹下面有什么     ← 命中，真实调用 list_dir
 *   玩家：画个重点                            ← 没命中，工具被关掉
 *   助手：「让我先把这堆文件翻出来看看」        ← 只是说说，没有工具可调
 *   玩家：进行的怎么样了
 *   助手：「刚开扫，文件我还在翻」              ← 编造进度
 *
 * 修复思路：把「最近真正用过文件工具的路径」记成一份轻量任务状态，
 * 在有效期内（默认 4 轮）持续开放文件工具，并把状态注入 system prompt，
 * 让模型要么真的继续调用工具，要么如实说没做。
 */

export interface PendingLocalTask {
  /** 最近涉及的本地路径（新的在前，最多 5 条） */
  paths: string[];
  /** 最近一次调用的文件工具名 */
  lastTool: string;
  /** 还允许影响多少轮对话；每次真正调用工具会重置 */
  turnsLeft: number;
  updatedAt: number;
}

/** 一次工具调用后，任务状态保活的轮数 */
export const PENDING_TASK_TURNS = 4;
const MAX_TRACKED_SESSIONS = 200;
const MAX_PATHS = 5;

const tasks = new Map<string, PendingLocalTask>();

function touch(sessionId: string, task: PendingLocalTask): void {
  tasks.delete(sessionId);
  tasks.set(sessionId, task);
  while (tasks.size > MAX_TRACKED_SESSIONS) {
    const oldest = tasks.keys().next().value as string | undefined;
    if (!oldest) break;
    tasks.delete(oldest);
  }
}

/** 记录一次真实的文件工具调用，重置保活轮数 */
export function noteLocalFsUse(sessionId: string, tool: string, path?: string): void {
  const current = tasks.get(sessionId);
  const normalized = (path ?? "").trim().replace(/[\\/]+$/, "");
  const paths = [...(current?.paths ?? [])];
  if (normalized && !paths.includes(normalized)) {
    paths.unshift(normalized);
  }
  touch(sessionId, {
    paths: paths.slice(0, MAX_PATHS),
    lastTool: tool,
    turnsLeft: PENDING_TASK_TURNS,
    updatedAt: Date.now(),
  });
}

/** 玩家消息里提到本地路径时登记（还没调用工具也算"待办"） */
export function noteMentionedPath(sessionId: string, path: string): void {
  const normalized = path.trim().replace(/[\\/]+$/, "");
  if (!normalized) return;
  const current = tasks.get(sessionId);
  if (current?.paths.includes(normalized)) {
    // 已登记：只续命，不动 lastTool
    touch(sessionId, { ...current, turnsLeft: PENDING_TASK_TURNS, updatedAt: Date.now() });
    return;
  }
  noteLocalFsUse(sessionId, current?.lastTool ?? "mention", normalized);
}

/** 每个新用户轮次开始时调用一次：任务状态逐渐过期 */
export function expirePendingTask(sessionId: string): void {
  const current = tasks.get(sessionId);
  if (!current) return;
  const turnsLeft = current.turnsLeft - 1;
  if (turnsLeft <= 0) {
    tasks.delete(sessionId);
    return;
  }
  touch(sessionId, { ...current, turnsLeft });
}

export function getPendingLocalTask(sessionId: string): PendingLocalTask | undefined {
  return tasks.get(sessionId);
}

export function clearPendingLocalTask(sessionId: string): void {
  tasks.delete(sessionId);
}

/** 测试用：清空全部会话状态 */
export function resetTaskState(): void {
  tasks.clear();
}

/** 从文本里取第一个本地绝对路径（Windows 盘符路径优先） */
export function findLocalPathInText(text: string): string | undefined {
  if (!text) return undefined;
  const windows = text.match(/[A-Za-z]:[\\/][^\s"'<>|?*，。；：！？、）】\r\n]*/);
  if (windows?.[0]) {
    return windows[0].replace(/[\\/]+$/, "");
  }
  return undefined;
}

/** 从最近的消息里找路径（新的消息优先） */
export function findLocalPathInMessages(messages: string[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const found = findLocalPathInText(messages[index]);
    if (found) return found;
  }
  return undefined;
}

/**
 * 模型是否在「只承诺、不动手」：
 * 「让我先把这堆文件翻出来看看」「正在扫描」「马上读一下」
 */
export function looksLikeActionPromise(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /(让我|我先|我这就|这就去|马上|稍等|等我|我去)[^。！？\n]{0,20}(看看|看一下|瞧瞧|翻|翻翻|读|读读|扫|扫描|查|查查|找|找找|整理|梳理|扒|研究|过一遍)/.test(
      trimmed
    ) ||
    /(正在|正|刚)(开始|开)?(扫描|翻阅|翻|读|整理|梳理|检索|搜索|扒|扫)/.test(trimmed) ||
    /我先.{0,10}(动手|开始|处理|看一下|看看)/.test(trimmed)
  );
}

/** 模型是否在虚报进度（"正在扫描""快读完了""已经翻了 20 篇"） */
export function looksLikeProgressClaim(text: string): boolean {
  if (!text) return false;
  return /(刚(刚)?(开|开始)?|正在|已经|还在)(扫描|翻阅|翻|读|整理|梳理|检索|搜索|扒)|读了?了?\s*\d+\s*(篇|个|份)|快(读|扫|翻)(完|好)了/.test(
    text
  );
}

/** 玩家是否只是在追问进度，而不是提出新的搜索需求 */
export function isProgressFollowUp(text: string): boolean {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /(进行|进展|进度|做到哪|搞|弄|做)(得|的)?(怎么样|如何|到哪)/.test(trimmed) ||
    /(还要|大概|得|需要)(等)?多久/.test(trimmed) ||
    /(好了|弄好|读完|扫完|翻完|整理好)(了)?(没|吗|没有)/.test(trimmed) ||
    /^(继续|接着来|然后呢|别停|接着)/.test(trimmed) ||
    /(你|银狼).{0,6}(在|有).{0,4}(做|干活|处理|读)/.test(trimmed)
  );
}