/**
 * 本地时间工具 —— 按指定 IANA 时区计算「当天日期」与「当日分钟数」
 *
 * 背景：主动关怀的静默时段与每日上限都依赖「用户视角的当天」，
 * 直接使用 UTC（toISOString 前缀）在非 UTC+0 时区会算错日期边界。
 * 未配置时区时回退到服务进程所在时区，行为与改动前一致。
 */

/** 校验时区名；非法返回 undefined（回退系统时区） */
function safeZone(timeZone?: string): string | undefined {
  if (!timeZone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

/** 该时区下的日期键 YYYY-MM-DD */
export function dateKey(now: Date = new Date(), timeZone?: string): string {
  const zone = safeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "0000";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/** 该时区下当天已过的分钟数（0–1439） */
export function minutesOfDay(now: Date = new Date(), timeZone?: string): number {
  const zone = safeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  return hour * 60 + minute;
}

/** HH:MM 解析为分钟数；非法输入返回 NaN */
export function parseClock(value: string): number {
  const [h, m] = value.split(":");
  const hour = Number(h);
  const minute = Number(m ?? "0");
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return Number.NaN;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return Number.NaN;
  return hour * 60 + minute;
}
