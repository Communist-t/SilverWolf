/**
 * 本地文件读取能力 —— 对外工具层
 *
 * 三个只读工具：
 * - list_dir：浏览目录结构，先定位再读；
 * - read_file：按行区间读取文本，带行号；
 * - search_files：正则搜索内容，支持 glob 过滤与三种输出模式。
 *
 * 统一在这里做三件事：OpenAI function calling schema、执行分发、审计与调用预算。
 */

import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { logger } from "../../logger.js";
import { LocalFsError, getLocalFsSettings } from "./paths.js";
import { readLocalFile } from "./read.js";
import { listLocalDirectory, searchLocalFiles } from "./search.js";

/** 单次聊天请求独立的本地文件调用预算，不能在并发请求之间共享。 */
export interface LocalFsRequestBudget {
  calls: number;
  readonly maxCalls: number;
}

/** 每次新的聊天请求创建一个独立预算。 */
export function beginLocalFsRequest(limit?: number): LocalFsRequestBudget {
  const settings = getLocalFsSettings();
  const maxCalls = typeof limit === "number" && limit > 0
    ? Math.floor(limit)
    : settings.maxCallsPerRequest;
  return { calls: 0, maxCalls };
}

function consumeBudget(request: LocalFsRequestBudget): void {
  if (request.calls >= request.maxCalls) {
    throw new LocalFsError(
      `本轮已调用本地文件工具 ${request.calls} 次，达到上限（${request.maxCalls}）。` +
        `请直接基于已读取到的内容回答；如仍需更多内容，可以缩小范围后再让玩家发起一次新的请求。`
    );
  }
  request.calls += 1;
}

/** 当前允许读取的根目录，供系统提示展示 */
export function describeLocalFsRoots(): string[] {
  const settings = getLocalFsSettings();
  return settings.enabled ? [...settings.roots] : [];
}

export const LOCAL_FS_TOOL_NAMES = ["list_dir", "read_file", "search_files"] as const;

export type LocalFsToolName = (typeof LOCAL_FS_TOOL_NAMES)[number];

/** 构建本地文件工具定义；功能关闭时返回空数组 */
export function buildLocalFsTools(): ChatCompletionTool[] {
  const settings = getLocalFsSettings();
  if (!settings.enabled) return [];

  return [
    {
      type: "function",
      function: {
        name: "list_dir",
        description:
          "列出本地目录的内容（只读）。当玩家给出一个目录路径、或你需要先确认目录里有哪些文件时使用。会跳过 .env、.git、node_modules 等受保护内容。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "目录绝对路径，例如 D:\\docs\\项目笔记" },
            depth: { type: "number", description: "展开层数，1-3，默认 1（只看当前层）" },
            limit: { type: "number", description: "最多列出多少项，默认 200" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description:
          "读取本地文本文件（只读），返回带行号的内容。适合读取 .md / .txt / .json / 代码等纯文本。大文件请用 offset+limit 分段读取；不要一次读整个大文件。",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "文件绝对路径，例如 D:\\docs\\README.md" },
            offset: { type: "number", description: "起始行号，从 1 开始；默认 1" },
            limit: { type: "number", description: "本次读取的最大行数，默认 2000，最大 5000" },
          },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_files",
        description:
          "在本地目录中按正则或字面量搜索文件内容（只读）。适合先在大量文档里定位关键字，再按行号用 read_file 精读。可用 glob 限定文件类型（如 *.md）。",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "要搜索的正则表达式或文本，例如 FileRead 或 \"文件(读取|读取器)\"" },
            path: { type: "string", description: "搜索根目录（或单个文件）的绝对路径" },
            glob: { type: "string", description: "可选的文件名过滤，例如 *.md、**/*.ts" },
            output_mode: {
              type: "string",
              enum: ["content", "files_with_matches", "count"],
              description: "输出形式：content 显示匹配行（默认），files_with_matches 只列文件，count 统计每个文件命中数",
            },
            ignore_case: { type: "boolean", description: "是否忽略大小写，默认 false" },
            context_lines: { type: "number", description: "content 模式下每个命中行前后附带的上下文行数，0-5，默认 0" },
            head_limit: { type: "number", description: "最多返回多少条匹配，默认 100，最大 500" },
          },
          required: ["pattern", "path"],
        },
      },
    },
  ];
}

/** 执行一个本地文件工具调用 */
export async function executeLocalFsTool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  request: LocalFsRequestBudget = beginLocalFsRequest()
): Promise<string> {
  const settings = getLocalFsSettings();
  if (!settings.enabled) {
    throw new LocalFsError("本地文件读取功能已被停用（LOCAL_FS_ENABLED=false）。");
  }

  consumeBudget(request);
  signal?.throwIfAborted();

  const started = Date.now();
  try {
    switch (name) {
      case "list_dir":
        return await listLocalDirectory({
          path: String(args.path ?? ""),
          depth: args.depth === undefined ? undefined : Number(args.depth),
          limit: args.limit === undefined ? undefined : Number(args.limit),
        });
      case "read_file":
        return await readLocalFile({
          path: String(args.path ?? ""),
          offset: args.offset === undefined ? undefined : Number(args.offset),
          limit: args.limit === undefined ? undefined : Number(args.limit),
        });
      case "search_files":
        return await searchLocalFiles({
          pattern: String(args.pattern ?? ""),
          path: String(args.path ?? ""),
          glob: args.glob === undefined ? undefined : String(args.glob),
          output_mode:
            args.output_mode === "files_with_matches" || args.output_mode === "count"
              ? args.output_mode
              : "content",
          ignore_case: Boolean(args.ignore_case),
          context_lines: args.context_lines === undefined ? undefined : Number(args.context_lines),
          head_limit: args.head_limit === undefined ? undefined : Number(args.head_limit),
        });
      default:
        throw new LocalFsError(`未知的本地文件工具：${name}`);
    }
  } finally {
    logger.info("local-fs", "tool finished", {
      tool: name,
      durationMs: Date.now() - started,
      callIndex: request.calls,
    });
  }
}