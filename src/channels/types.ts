/**
 * 通道适配层 —— 统一消息模型
 *
 * 设计目的：
 *  - Agent 编排引擎（chat-agent）只跟这套内部模型打交道，不感知消息来自网页 / 微信 / QQ；
 *  - 每个 IM 通道实现自己的适配器，负责「IM 原始消息 ↔ 内部模型」双向转换；
 *  - 出站消息（含主动关怀、提醒、语音）由 Transport 出口层统一投递。
 *
 * 通道标识：
 *  - web     现有网页 SSE（内置通道）
 *  - wechat  个人微信小号（规划位，适配器待落地）
 *  - qq      QQ（规划位，适配器待落地）
 */

/** 支持的消息通道 */
export type ChannelKind = "web" | "wechat" | "qq";

/** 入站消息：某通道发来的一条用户消息 */
export interface InboundMessage {
  /** 来源通道 */
  channel: ChannelKind;
  /** 通道内的发送方标识（微信 wxid / QQ openid 或 uin / web 下的 ownerId） */
  senderId: string;
  /** 发送方展示名（昵称，可为空） */
  senderName?: string;
  /** 文本内容；语音/图片等非文本消息先转成文本后再填这里 */
  text: string;
  /** 通道内会话标识（群聊 roomid / 私聊会话；web 下为 sessionId） */
  channelConversationId?: string;
  /** 是否群聊消息（群消息默认不进自动应答，由白名单/指令开关控制） */
  isGroup?: boolean;
  /** 附件（图片/文件/语音），目前预留，后续接入 ASR/识图时使用 */
  attachments?: InboundAttachment[];
  /** 原始消息透传（适配器自用，不进 LLM 上下文） */
  raw?: unknown;
}

export interface InboundAttachment {
  type: "image" | "file" | "voice" | "video";
  /** 本地临时路径或远端 URL */
  url?: string;
  /** 语音转写后的文本（ASR 完成后回填） */
  transcript?: string;
  name?: string;
  size?: number;
}

/** 出站消息：Agent 要投递给用户的一条消息 */
export interface OutboundMessage {
  /** 目标通道 */
  channel: ChannelKind;
  /** 目标发送方标识（与入站 senderId 对应） */
  receiverId: string;
  /** 内部归属用户（记忆 / 会话隔离用） */
  ownerId: string;
  /** 纯文本正文 */
  text: string;
  /** 会话标识（落库到哪一个 session） */
  sessionId?: string;
  /** 消息来源：reply=被动回复，proactive=主动关怀/问候，reminder=到期提醒 */
  source: "reply" | "proactive" | "reminder";
  /** 是否附带语音（适配器负责把文本合成语音并按通道格式发出） */
  withVoice?: boolean;
  /** 语音音色（透传给 TTS），缺省走默认音色 */
  voice?: string;
  /** 通道内会话标识（回复群聊时回填） */
  channelConversationId?: string;
  /** 适配器自用透传字段 */
  raw?: unknown;
}

/** 通道能力声明（适配器注册时上报） */
export interface ChannelCapabilities {
  /** 能否接收文本 */
  inboundText: boolean;
  /** 能否发送文本 */
  outboundText: boolean;
  /** 能否发送语音条 */
  outboundVoice: boolean;
  /** 能否接收语音并转写 */
  inboundVoice: boolean;
}
