import { test } from "node:test";
import assert from "node:assert/strict";

const CAPABILITIES = {
  inboundText: true,
  outboundText: true,
  outboundVoice: false,
  inboundVoice: false,
} as const;

const MESSAGE = {
  channel: "wechat" as const,
  receiverId: "wxid_test",
  ownerId: "owner_test",
  text: "在吗",
  source: "proactive" as const,
};

test("适配器投递卡死时按超时失败返回，不阻塞调用方", async () => {
  // 必须在导入 transport 之前设置，config 在模块加载时读取该变量
  process.env.CHANNEL_DELIVER_TIMEOUT_MS = "800";
  const { registerTransport, unregisterChannel, deliver } = await import(
    "../src/channels/transport.js"
  );

  registerTransport({
    kind: "wechat",
    capabilities: { ...CAPABILITIES },
    isOnline: () => true,
    // 永不 resolve，模拟适配器网络卡死
    deliver: () => new Promise<boolean>(() => {}),
  });

  try {
    const started = Date.now();
    const delivered = await deliver(MESSAGE);
    const elapsed = Date.now() - started;
    assert.equal(delivered, 0);
    assert.ok(elapsed >= 700, `应等待超时窗口（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 3000, `不应长时间阻塞（实际 ${elapsed}ms）`);
  } finally {
    unregisterChannel("wechat");
  }
});

test("适配器抛错时按失败处理，不向上抛出", async () => {
  const { registerTransport, unregisterChannel, deliver } = await import(
    "../src/channels/transport.js"
  );

  registerTransport({
    kind: "qq",
    capabilities: { ...CAPABILITIES },
    isOnline: () => true,
    deliver: async () => {
      throw new Error("adapter boom");
    },
  });

  try {
    const delivered = await deliver({ ...MESSAGE, channel: "qq" });
    assert.equal(delivered, 0);
  } finally {
    unregisterChannel("qq");
  }
});

test("isOnline 抛错的适配器按离线处理，不影响健康统计", async () => {
  const { registerTransport, unregisterChannel, transportStats, listTransports } = await import(
    "../src/channels/transport.js"
  );

  registerTransport({
    kind: "wechat",
    capabilities: { ...CAPABILITIES },
    isOnline: () => {
      throw new Error("status probe failed");
    },
    deliver: async () => true,
  });

  try {
    assert.equal(listTransports("wechat").length, 0);
    const stats = transportStats().find((s) => s.kind === "wechat");
    assert.equal(stats?.online, 0);
    assert.equal(stats?.total, 1);
  } finally {
    unregisterChannel("wechat");
  }
});
