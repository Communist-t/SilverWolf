/**
 * 银狼技能执行器（function calling）
 *
 * 把系统真实可执行的技能封装成 OpenAI function calling 工具，
 * 让银狼在对话中能主动决定调用技能并真正执行（写文件、搜索、天气、新闻）。
 * 与前端"能力插件"（/settings/skills 扫描 skills/ 文件夹）同源，但这里只暴露
 * 有确定性执行器的技能，避免定义了却执行失败。
 */

import { basename } from "node:path";
import { writeFileSync } from "node:fs";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { searchWeather } from "./weather-skill.js";
import { searchWeb } from "./web-search.js";
import { searchTechnologyNews } from "./skill-manager.js";
import { generateDocument } from "./document-generator.js";
import { buildLocalFsTools, executeLocalFsTool, LOCAL_FS_TOOL_NAMES } from "./local-fs/index.js";
import type { LocalFsRequestBudget } from "./local-fs/index.js";
import { isDownloadableGeneratedFile, produceGeneratedFile } from "./generated-file-store.js";
import { logger } from "../logger.js";

// ── 工具定义（OpenAI function calling schema）───────────────

export interface ExecutableSkill {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<string>;
}

/** 生成给模型的文件结果描述；目录外白名单产物不伪造 Web 下载链接。 */
function describeGeneratedFile(outputPath: string, size: number): string {
  const lines = [`已写入文件成功。`, `文件路径：${outputPath}`];
  if (isDownloadableGeneratedFile(outputPath)) {
    const name = basename(outputPath);
    lines.push(`下载链接：[${name}](/files/${encodeURIComponent(name)})`);
  }
  lines.push(`文件大小：${size} 字节。`);
  return lines.join("\n");
}

async function runWriteMarkdown(args: Record<string, unknown>): Promise<string> {
  const filename = String(args.filename ?? "").trim();
  const content = String(args.content ?? "");
  const directory = args.directory ? String(args.directory).trim() : undefined;
  const file = await produceGeneratedFile(directory, filename, async (temporaryPath) => {
    writeFileSync(temporaryPath, content, { encoding: "utf-8", flag: "wx" });
  }, { allowEmpty: true });
  return describeGeneratedFile(file.path, file.size);
}

async function runWebSearch(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) throw new Error("搜索关键词不能为空");
  const response = await searchWeb(query, 5, "general", { signal });
  if (response.results.length === 0) {
    return "搜索完成，但没有找到可用结果。";
  }
  return response.results
    .map(
      (r, i) =>
        `${i + 1}. ${r.title}\n   ${r.url}\n   ${(r.snippet || r.content || "").slice(0, 200)}`
    )
    .join("\n");
}

async function runWeather(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const location = String(args.location ?? "").trim();
  if (!location) throw new Error("城市不能为空");
  const day = String(args.day ?? "今日").trim();
  const queries = [`${location} ${day}天气`, `${location} ${day}天气预报`];
  const results = await searchWeather(queries, signal);
  if (results.length === 0) {
    return `没有查询到 ${location} ${day} 的天气数据。`;
  }
  return results
    .map((r, i) => `${i + 1}. ${r.title}\n   ${r.snippet || r.content || ""}`)
    .join("\n");
}

async function runNewsSearch(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const keyword = String(args.keyword ?? "").trim();
  if (!keyword) throw new Error("新闻关键词不能为空");
  const result = await searchTechnologyNews(keyword, { limit: 8, signal });
  if (result.total_found === 0) {
    return `没有找到关于"${keyword}"的新闻${result.error ? `：${result.error}` : ""}`;
  }
  return result.results
    .map((r, i) => `${i + 1}. ${r.title}（${r.source || "未知来源"}）\n   ${r.url}`)
    .join("\n");
}

// ── 文档技能（docx / pptx / pdf，纯 JS 生成器，不依赖 Python）─────

/** 校验并补齐文档扩展名；目录与发布由统一产物边界处理。 */
function resolveDocFilename(filename: string, ext: string): string {
  const rawName = String(filename || "").trim();
  if (!rawName) throw new Error("文件名不能为空");
  const targetExt = ext.startsWith(".") ? ext : `.${ext}`;
  return rawName.toLowerCase().endsWith(targetExt)
    ? rawName
    : `${rawName}${targetExt}`;
}

async function runCreateDocx(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const filename = resolveDocFilename(String(args.filename ?? ""), ".docx");
  const content = String(args.content ?? "");
  if (!content.trim()) throw new Error("文档内容不能为空");
  const file = await produceGeneratedFile(
    args.directory ? String(args.directory) : undefined,
    filename,
    async (temporaryPath) => {
      await generateDocument("create_docx", {
        output: temporaryPath,
        title: args.title ? String(args.title) : "",
        content,
      });
      signal?.throwIfAborted();
    }
  );
  return describeGeneratedFile(file.path, file.size);
}

async function runCreatePptx(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const filename = resolveDocFilename(String(args.filename ?? ""), ".pptx");
  const slides = Array.isArray(args.slides)
    ? args.slides.map((s) => ({
        title: String((s as any)?.title ?? ""),
        points: Array.isArray((s as any)?.points)
          ? ((s as any).points as unknown[]).map((p) => String(p))
          : [],
      }))
    : [];
  if (slides.length === 0) throw new Error("至少需要一页幻灯片");
  const file = await produceGeneratedFile(
    args.directory ? String(args.directory) : undefined,
    filename,
    async (temporaryPath) => {
      await generateDocument("create_pptx", {
        output: temporaryPath,
        title: args.title ? String(args.title) : "",
        slides,
      });
      signal?.throwIfAborted();
    }
  );
  return describeGeneratedFile(file.path, file.size);
}

async function runCreatePdf(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  const filename = resolveDocFilename(String(args.filename ?? ""), ".pdf");
  const content = String(args.content ?? "");
  if (!content.trim()) throw new Error("文档内容不能为空");
  const file = await produceGeneratedFile(
    args.directory ? String(args.directory) : undefined,
    filename,
    async (temporaryPath) => {
      await generateDocument("create_pdf", {
        output: temporaryPath,
        title: args.title ? String(args.title) : "",
        content,
      });
      signal?.throwIfAborted();
    }
  );
  return describeGeneratedFile(file.path, file.size);
}

/** 银狼可主动调用的技能列表（真实可执行） */
export const SKILL_TOOLS: ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "write_markdown",
      description:
        "把文本内容写入一个 Markdown 或普通文本文件（如 .md/.txt），保存到本地磁盘。当玩家要求“写一个文件”“保存成 md 文档”“把内容生成文件”时使用。单次 content 请控制在 2000 字以内；更长的内容请拆成多个文件或多个步骤写入（不要一次塞整篇长文）。",
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", description: "文件名，必须带扩展名，例如 hello.md、notes.txt，不要包含路径" },
          content: { type: "string", description: "要写入文件的完整文本内容（单次建议不超过 2000 字）" },
          directory: { type: "string", description: "可选。目标目录必须位于 data/generated 或 GENERATED_FS_ROOTS 白名单内；同名文件自动生成新版本，不覆盖旧文件" },
        },
        required: ["filename", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "通用联网搜索。当玩家需要实时信息、产品价格、技术文档、论文、新闻等而你现有知识不够用时使用。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索关键词" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "weather",
      description: "查询某个城市的实时天气、气温、降雨和空气质量。",
      parameters: {
        type: "object",
        properties: {
          location: { type: "string", description: "城市名，如 武汉、北京" },
          day: { type: "string", enum: ["今日", "明日", "后日"], description: "查询哪一天，默认今日" },
        },
        required: ["location"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "news_search",
      description: "搜索科技新闻与今日热点，返回带来源的新闻条目。",
      parameters: {
        type: "object",
        properties: {
          keyword: { type: "string", description: "新闻关键词，如 AI、芯片、新能源汽车" },
        },
        required: ["keyword"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_docx",
      description:
        "生成 Word 文档（.docx）。正文默认使用宋体，标题使用加粗标题样式。内容支持 Markdown 风格：以 # 开头的行作为标题，- 开头的行作为项目符号。生成后给出下载链接。当玩家要求“生成 Word 文档”“写一份 docx”“做个文档”时使用。单次 content 请控制在 2000 字以内（只写要点和结构）；需要更长文档时，拆成多次调用生成多个文件，或先调用 write_markdown 存分节内容再汇总。",
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", description: "文件名，如 报告.docx、会议纪要.docx，不要包含路径" },
          title: { type: "string", description: "可选。文档大标题" },
          content: { type: "string", description: "文档正文内容，可用 # 标题、- 列表、普通段落（单次建议不超过 2000 字）" },
          directory: { type: "string", description: "可选。目标目录必须位于 data/generated 或 GENERATED_FS_ROOTS 白名单内；同名文件自动生成新版本，不覆盖旧文件" },
        },
        required: ["filename", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_pptx",
      description:
        "生成 PowerPoint 演示文稿（.pptx）。通过 slides 参数传入多页内容，每页含标题和要点列表，中文字体使用微软雅黑。生成后给出下载链接。当玩家要求“做一个 PPT”“生成演示文稿”“做课件”时使用。单次 slides 建议不超过 12 页、每页要点不超过 6 条；更多内容请拆成多个文件或多次调用。",
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", description: "文件名，如 汇报.pptx，不要包含路径" },
          title: { type: "string", description: "可选。演示主题" },
          slides: {
            type: "array",
            description: "幻灯片列表",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "本页标题" },
                points: {
                  type: "array",
                  items: { type: "string" },
                  description: "本页要点列表",
                },
              },
              required: ["title", "points"],
            },
          },
          directory: { type: "string", description: "可选。目标目录必须位于 data/generated 或 GENERATED_FS_ROOTS 白名单内；同名文件自动生成新版本，不覆盖旧文件" },
        },
        required: ["filename", "slides"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_pdf",
      description:
        "生成 PDF 文档。内容支持 Markdown 风格的标题与段落，中文使用系统中文字体渲染。生成后给出下载链接。当玩家要求“生成 PDF”“导出成 PDF”“做个 PDF 文档”时使用。单次 content 请控制在 2000 字以内；更长的内容请拆成多个文件。",
      parameters: {
        type: "object",
        properties: {
          filename: { type: "string", description: "文件名，如 说明.pdf，不要包含路径" },
          title: { type: "string", description: "可选。文档大标题" },
          content: { type: "string", description: "文档正文内容，可用 # 标题、普通段落（单次建议不超过 2000 字）" },
          directory: { type: "string", description: "可选。目标目录必须位于 data/generated 或 GENERATED_FS_ROOTS 白名单内；同名文件自动生成新版本，不覆盖旧文件" },
        },
        required: ["filename", "content"],
      },
    },
  },
];

export interface SkillExecutionContext {
  localFs?: LocalFsRequestBudget;
}

type SkillExecutor = (
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: SkillExecutionContext
) => Promise<string>;

const EXECUTORS: Record<string, SkillExecutor> = {
  write_markdown: runWriteMarkdown,
  web_search: runWebSearch,
  weather: runWeather,
  news_search: runNewsSearch,
  create_docx: runCreateDocx,
  create_pptx: runCreatePptx,
  create_pdf: runCreatePdf,
  // 本地文件读取（list_dir / read_file / search_files）
  ...Object.fromEntries(
    LOCAL_FS_TOOL_NAMES.map((name) => [
      name,
      (args, signal, context) => executeLocalFsTool(name, args, signal, context?.localFs),
    ])
  ),
};

/** 执行一个技能调用，返回给模型的文本结果 */
export async function executeSkill(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: SkillExecutionContext
): Promise<string> {
  const executor = EXECUTORS[name];
  if (!executor) {
    throw new Error(`未知技能: ${name}`);
  }

  // 审计只记参数名和结果规模，不落正文，避免把文档内容或密钥写进日志
  const startedAt = Date.now();
  const argKeys = Object.keys(args ?? {});
  logger.audit("tool", "tool.start", { name, argKeys, argCount: argKeys.length });
  try {
    const result = await executor(args, signal, context);
    logger.audit("tool", "tool.success", {
      name,
      durationMs: Date.now() - startedAt,
      resultChars: typeof result === "string" ? result.length : undefined,
    });
    return result;
  } catch (error) {
    logger.audit("tool", "tool.failure", {
      name,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

/** 构建传给 LLM 的 tools 参数（按需过滤已自动执行的技能） */
export function buildSkillTools(options?: { exclude?: string[] }): ChatCompletionTool[] {
  const exclude = new Set(options?.exclude ?? []);
  return [...SKILL_TOOLS, ...buildLocalFsTools()].filter((tool) => !exclude.has(tool.function.name));
}
