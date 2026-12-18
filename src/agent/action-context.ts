/**
 * 动作上下文判断：决定“这句话是不是在要求真的动手”，以及“上一轮产出了什么文件”。
 *
 * 背景：玩家说“不满意，字数太少了”“看完了没”这类话时，原实现既不会开工具，
 * 也不会强制模型执行，于是模型只回一句“这就去改”，实际什么都没做。
 */

export interface ArtifactRef {
  name: string;
  path?: string;
  url?: string;
  size?: number;
}

type ChatMessageLike = { role: string; content?: unknown };

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : ""
      )
      .join("\n");
  }
  return "";
}

/** 针对已生成文件的修改/验收类反馈 */
const ACTION_FEEDBACK_PATTERNS = [
  /不满意|不太满意|不满意/,
  /太少|字数|内容不够|不够长|不够详细|太短/,
  /改一下|改改|修改一下|修改下|调整一下|调整下|重写|重新写|重新生成|再生成|再改/,
  /扩写|扩到|扩展到|补充|增加|删掉|删除|精简/,
  /看完了|看完了没|数一下|数一遍|核对|检查一下|检查下|更新一下|更新下/,
  /继续改|接着改|按这个改|按我说的改/,
  // 进度/结果追问：模型上一轮说“这就去改”，玩家问“改的咋样了”也必须真的执行
  /咋样|如何了|进展|进度|到哪|好了没|好没好|弄好|改好|改完|效果/,
  /到底|然后呢|结果呢|所以呢/,
];

/** 纯问号/催促的短消息，结合上一轮“未兑现承诺”判断 */
const MINIMAL_PROGRESS_CUE = /^\s*(?:\?+|？+|[嗯啊哦]+[?？]?|在吗|人呢)\s*$/;

export function looksLikeActionFeedback(input: string): boolean {
  const text = input.trim();
  if (!text) return false;
  return ACTION_FEEDBACK_PATTERNS.some((pattern) => pattern.test(text));
}

/** 模型上一轮是否只给了承诺/进度话术，但很可能没真正动手 */
export function looksLikeUnfinishedAction(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /(让我|我先|我这就|这就去|马上|稍等|等我|我去)[^。！？\n]{0,20}(看看|看一下|瞧瞧|翻|翻翻|读|读读|扫|扫描|查|查查|找|找找|整理|梳理|扒|研究|过一遍|列|数)/.test(
      trimmed
    ) ||
    /(还没|没改|没弄|没做|没动|没开始|卡在)/.test(trimmed) ||
    /(正在|正|刚)(开始|开)?(扫描|翻阅|翻|读|整理|梳理|检索|搜索|扒|扫|改|数)/.test(trimmed)
  );
}

/** 取最近一条 assistant 文本（用于判断上一轮是否只承诺未执行） */
export function lastAssistantText(messages: ChatMessageLike[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "assistant") {
      const text = messageText(messages[i].content);
      if (text.trim()) return text;
    }
  }
  return "";
}

/** 玩家是否在追问进度/结果（含纯问号催促） */
export function looksLikeProgressFollowUp(input: string): boolean {
  const text = input.trim();
  if (!text) return false;
  if (MINIMAL_PROGRESS_CUE.test(text)) return true;
  return /咋样|如何了|进展|进度|到哪|好了没|好没好|弄好|改好|改完|效果|到底|然后呢|结果呢|所以呢/.test(
    text
  );
}

const ARTIFACT_PATH = /文件路径[：:]\s*([^\r\n]+?\.(?:docx|pdf|pptx|md|markdown|txt|csv|json|xlsx))/i;
// 模型经常只写“路径在 D:\...”，不一定带“文件路径：”标签，这里兜底识别盘符路径
const LOOSE_ARTIFACT_PATH = /([A-Za-z]:\\[^\r\n`"'）)]*?\.(?:docx|pdf|pptx|md|markdown|txt|csv|json|xlsx))/i;
const ARTIFACT_URL = /下载链接[：:]?\s*(?:\[[^\]\n]*\]\()?\s*(\/files\/[^\s)）]+)/i;
const ARTIFACT_SIZE = /文件大小[：:]\s*(\d+)\s*字节/i;

/** 从技能返回文本里解析产物（create_* / write_markdown 的结果格式固定包含这两行） */
export function extractArtifactFromToolResult(
  toolName: string,
  result: string
): ArtifactRef | null {
  if (!/^(create_(docx|pptx|pdf)|write_markdown)$/.test(toolName)) return null;
  const path = result.match(ARTIFACT_PATH)?.[1]?.trim();
  const url = result.match(ARTIFACT_URL)?.[1]?.trim();
  if (!path && !url) return null;
  const name = path
    ? path.split(/[\\/]/).pop() ?? ""
    : decodeURIComponent(url!.split("/").pop() ?? "");
  const sizeText = result.match(ARTIFACT_SIZE)?.[1];
  return { name, path, url, size: sizeText ? Number(sizeText) : undefined };
}

/** 扫描最近几轮助手回复，找出提到过的产物（用于判断“继续修改”的对象）
 * 从最新往旧扫，避免产物消息被后来的闲聊顶出窗口；最多返回 5 个。 */
export function findRecentArtifacts(messages: ChatMessageLike[], lookback = 60): ArtifactRef[] {
  const found: ArtifactRef[] = [];
  const recent = messages.slice(-lookback);
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const message = recent[i];
    if (message.role !== "assistant") continue;
    const text = messageText(message.content);
    if (!text) continue;
    const path =
      text.match(ARTIFACT_PATH)?.[1]?.trim() ?? text.match(LOOSE_ARTIFACT_PATH)?.[1]?.trim();
    const url = text.match(ARTIFACT_URL)?.[1]?.trim();
    if (!path && !url) continue;
    const name = path
      ? path.split(/[\\/]/).pop() ?? ""
      : decodeURIComponent(url!.split("/").pop() ?? "");
    const key = path ?? url ?? name;
    if (found.some((item) => (item.path ?? item.url ?? item.name) === key)) continue;
    found.push({ name, path, url });
    if (found.length >= 5) break;
  }
  return found;
}

/** 给玩家看的工具调用摘要，不泄露正文，只说明动作和目标 */
export function describeToolCall(name: string, args: Record<string, unknown>): string {
  const text = (key: string, max = 60): string => {
    const value = args[key];
    if (typeof value !== "string") return "";
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
  };
  const contentLength = typeof args.content === "string" ? args.content.length : 0;

  switch (name) {
    case "read_file":
      return `读取文件 ${text("path", 90)}`;
    case "list_dir":
      return `查看目录 ${text("path", 90) || "当前目录"}`;
    case "search_files":
      return `搜索文件 ${text("query")}`;
    case "write_markdown":
      return `写入 Markdown「${text("filename")}」，正文 ${contentLength} 字`;
    case "create_docx":
      return `生成 Word「${text("filename")}」，正文 ${contentLength} 字`;
    case "create_pptx":
      return `生成 PPT「${text("filename")}」`;
    case "create_pdf":
      return `生成 PDF「${text("filename")}」，正文 ${contentLength} 字`;
    case "web_search":
      return `联网搜索「${text("query")}」`;
    case "news_search":
      return `搜索新闻「${text("query")}」`;
    case "weather":
      return `查询天气「${text("query") || text("location")}」`;
    default:
      return `调用 ${name}`;
  }
}

/** 工具结果摘要：只取首行，避免把整篇正文灌进过程区 */
export function summarizeToolResult(result: string, max = 90): string {
  const firstLine = result.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const compact = firstLine.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}
