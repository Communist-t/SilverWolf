import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { initDatabase, pool, closePool } from "../src/db/pool.js";
import {
  claimProactiveSlot,
  releaseProactiveSlot,
  getPresence,
} from "../src/channels/presence-store.js";

const OWNER = "test-proactive-claim-owner";

async function resetOwner(): Promise<void> {
  await pool.query("DELETE FROM user_presence WHERE owner_id = $1", [OWNER]);
}

before(async () => {
  await initDatabase();
  await resetOwner();
});

after(async () => {
  await resetOwner();
  await closePool();
});

test("首次占位成功并记录当日计数与占位时间", async () => {
  await resetOwner();
  const result = await claimProactiveSlot(OWNER, { maxPerDay: 3, minIntervalMinutes: 120 });
  assert.equal(result.claimed, true);
  assert.equal(result.countToday, 1);

  const presence = await getPresence(OWNER);
  assert.ok(presence);
  assert.equal(presence.proactiveCountToday, 1);
  assert.ok(presence.lastProactiveAt, "应记录上次主动消息时间");
});

test("最小间隔内再次占位被拒，间隔过后可再占位", async () => {
  await resetOwner();
  const now = new Date("2026-11-14T12:00:00Z");

  const first = await claimProactiveSlot(OWNER, {
    maxPerDay: 5,
    minIntervalMinutes: 120,
    now,
  });
  assert.equal(first.claimed, true);

  // 1 分钟后：仍在 120 分钟间隔内
  const soon = await claimProactiveSlot(OWNER, {
    maxPerDay: 5,
    minIntervalMinutes: 120,
    now: new Date(now.getTime() + 60_000),
  });
  assert.equal(soon.claimed, false);

  // 130 分钟后：间隔已过，额度未满
  const later = await claimProactiveSlot(OWNER, {
    maxPerDay: 5,
    minIntervalMinutes: 120,
    now: new Date(now.getTime() + 130 * 60_000),
  });
  assert.equal(later.claimed, true);
  assert.equal(later.countToday, 2);
});

test("当日额度用尽后拒绝占位，额度可释放", async () => {
  await resetOwner();
  const now = new Date("2026-11-14T12:00:00Z");

  // 无最小间隔、额度 1 的情况下连续占位两次
  const first = await claimProactiveSlot(OWNER, {
    maxPerDay: 1,
    minIntervalMinutes: 0,
    now,
  });
  assert.equal(first.claimed, true);

  const second = await claimProactiveSlot(OWNER, {
    maxPerDay: 1,
    minIntervalMinutes: 0,
    now: new Date(now.getTime() + 1000),
  });
  assert.equal(second.claimed, false, "额度已满应拒绝");

  // 生成失败释放额度后，可再次占位
  await releaseProactiveSlot(OWNER, new Date(now.getTime() + 2000));
  const presence = await getPresence(OWNER);
  assert.equal(presence?.proactiveCountToday, 0);

  const third = await claimProactiveSlot(OWNER, {
    maxPerDay: 1,
    minIntervalMinutes: 0,
    now: new Date(now.getTime() + 3000),
  });
  assert.equal(third.claimed, true, "释放后应能重新占位");
});

test("并发占位不会超过当日额度", async () => {
  await resetOwner();
  const now = new Date("2026-11-14T12:00:00Z");
  const maxPerDay = 3;

  // 10 个并发请求争抢 3 个额度：应恰好 3 个成功
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      claimProactiveSlot(OWNER, { maxPerDay, minIntervalMinutes: 0, now })
    )
  );
  const claimed = results.filter((r) => r.claimed).length;
  assert.equal(claimed, maxPerDay);

  const presence = await getPresence(OWNER);
  assert.equal(presence?.proactiveCountToday, maxPerDay);
});
