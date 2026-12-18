import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isQuietHour,
  cleanProactiveReply,
  resolveIdleMinutes,
} from "../src/channels/proactive-service.js";
import { shouldWriteNow } from "../src/channels/presence-store.js";
import { dateKey, minutesOfDay, parseClock } from "../src/utils/local-time.js";

/** 构造指定本地时分的时间对象 */
function at(hour: number, minute: number): Date {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  return d;
}

test("静默时段：跨零点区间覆盖深夜与清晨", () => {
  // 默认 23:00–08:00
  assert.equal(isQuietHour(at(23, 30)), true);
  assert.equal(isQuietHour(at(0, 15)), true);
  assert.equal(isQuietHour(at(7, 59)), true);
  assert.equal(isQuietHour(at(8, 0)), false);
  assert.equal(isQuietHour(at(12, 0)), false);
  assert.equal(isQuietHour(at(22, 59)), false);
});

test("静默时段：边界整点不包含结束端", () => {
  assert.equal(isQuietHour(at(23, 0)), true);
  assert.equal(isQuietHour(at(8, 0)), false);
});

test("输出清洗：去除首尾引号与前缀，压缩空白", () => {
  assert.equal(cleanProactiveReply("「在干嘛呢，今天上线没？」"), "在干嘛呢，今天上线没？");
  assert.equal(cleanProactiveReply("主动消息：  哼，才不是想你了"), "哼，才不是想你了");
  assert.equal(cleanProactiveReply("  晚上好，别熬太晚  "), "晚上好，别熬太晚");
});

test("输出清洗：空串与纯空白返回空串", () => {
  assert.equal(cleanProactiveReply(""), "");
  assert.equal(cleanProactiveReply("   "), "");
});

test("输出清洗：超长文本截断到 300 字", () => {
  const long = "啊".repeat(400);
  const out = cleanProactiveReply(long);
  assert.equal(out.length, 300);
});

test("输出清洗：内部推理与提示词泄漏直接丢弃", () => {
  assert.equal(cleanProactiveReply("请生成你现在主动发给玩家的一句话"), "");
  assert.equal(cleanProactiveReply("我们 need produce one sentence as 银狼, active message"), "");
  assert.equal(cleanProactiveReply("作为银狼，我应该说点什么"), "");
});

test("静默时段：按指定时区判定，不受进程时区影响", () => {
  // UTC 15:30 = Asia/Shanghai 23:30（静默），= UTC 15:30（非静默）
  const instant = new Date("2026-11-14T15:30:00Z");
  assert.equal(isQuietHour(instant, "Asia/Shanghai"), true);
  assert.equal(isQuietHour(instant, "UTC"), false);
  // UTC 00:30 = Asia/Shanghai 08:30（非静默）
  const morning = new Date("2026-11-14T00:30:00Z");
  assert.equal(isQuietHour(morning, "Asia/Shanghai"), false);
});

test("时区工具：日期键与当日分钟数按目标时区计算", () => {
  const instant = new Date("2026-11-14T16:30:00Z");
  assert.equal(dateKey(instant, "Asia/Shanghai"), "2026-11-15");
  assert.equal(dateKey(instant, "UTC"), "2026-11-14");
  assert.equal(minutesOfDay(instant, "Asia/Shanghai"), 30);
  assert.equal(minutesOfDay(instant, "UTC"), 16 * 60 + 30);
});

test("时区工具：非法时区回退系统时区且不抛错", () => {
  const instant = new Date("2026-11-14T16:30:00Z");
  assert.equal(dateKey(instant, "Not/AZone"), dateKey(instant, undefined));
  assert.doesNotThrow(() => minutesOfDay(instant, "Not/AZone"));
});

test("时钟解析：合法与非法输入", () => {
  assert.equal(parseClock("23:00"), 23 * 60);
  assert.equal(parseClock("08:30"), 8 * 60 + 30);
  assert.equal(parseClock("00:00"), 0);
  assert.equal(parseClock("24:00"), Number.NaN);
  assert.equal(parseClock("8:70"), Number.NaN);
  assert.equal(parseClock("abc"), Number.NaN);
});

test("空闲判定：取最新活跃线索，防抖窗口内不判为空闲", () => {
  const nowMs = Date.parse("2026-11-14T12:00:00Z");
  // 数据库记录 3 小时前，内存记录 1 分钟前 → 以内存为准（1 分钟）
  const idle = resolveIdleMinutes({
    presenceLastActiveAt: "2026-11-14T09:00:00Z",
    memoryLastActiveMs: nowMs - 60_000,
    nowMs,
  });
  assert.equal(Math.round(idle ?? -1), 1);
});

test("空闲判定：只取最旧记录时不误判为最新", () => {
  const nowMs = Date.parse("2026-11-14T12:00:00Z");
  const idle = resolveIdleMinutes({
    presenceLastActiveAt: "2026-11-14T09:00:00Z",
    sessionUpdatedAt: "2026-11-14T10:00:00Z",
    nowMs,
  });
  // 会话比档案更新，应取 10:00 → 120 分钟
  assert.equal(Math.round(idle ?? -1), 120);
});

test("空闲判定：无任何线索返回 null", () => {
  const nowMs = Date.parse("2026-11-14T12:00:00Z");
  assert.equal(resolveIdleMinutes({ nowMs }), null);
  assert.equal(resolveIdleMinutes({ presenceLastActiveAt: null, nowMs }), null);
});

test("写库防抖：窗口内不重复写，窗口外或关闭时立即写", () => {
  // 没有历史写入记录 → 立即写
  assert.equal(shouldWriteNow(undefined, 1000, 60), true);
  // 距离上次写入不足窗口 → 不写
  assert.equal(shouldWriteNow(1000, 30_000, 60), false);
  // 距离上次写入超过窗口 → 写
  assert.equal(shouldWriteNow(1000, 61_000, 60), true);
  assert.equal(shouldWriteNow(0, 61_000, 60), true);
  // 防抖关闭（0 秒）→ 每次消息都写
  assert.equal(shouldWriteNow(1000, 1001, 0), true);
});
