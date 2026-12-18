import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { type AddressInfo } from "node:net";

import { fetchWithTimeout } from "../src/tools/http-utils.js";

async function withServer(
  handler: Parameters<typeof createServer>[1],
  run: (baseURL: string) => Promise<void>
): Promise<void> {
  const server: Server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

async function closedPort(): Promise<number> {
  const probe: Server = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

test("超时错误带上请求地址与超时时间，不再只有 fetch failed", async () => {
  await withServer(() => {
    // 故意不响应，触发超时
  }, async (baseURL) => {
    await assert.rejects(
      () => fetchWithTimeout(`${baseURL}/slow`, 300),
      (error: Error) => {
        assert.match(error.message, /请求超时（300ms）/);
        assert.match(error.message, new RegExp(baseURL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        assert.equal((error.cause as Error)?.name, "AbortError");
        return true;
      }
    );
  });
});

test("连接失败错误带上底层错误码", async () => {
  const port = await closedPort();

  await assert.rejects(
    () => fetchWithTimeout(`http://127.0.0.1:${port}/unreachable`, 2000),
    (error: Error) => {
      assert.match(error.message, /网络请求失败/);
      assert.match(error.message, /ECONNREFUSED|UND_ERR/);
      assert.match(error.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
      return true;
    }
  );
});

test("调用方主动取消时保留原始错误，不伪装成网络失败", async () => {
  const port = await closedPort();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => fetchWithTimeout(`http://127.0.0.1:${port}/cancelled`, 2000, { signal: controller.signal }),
    (error: Error) => {
      assert.doesNotMatch(error.message, /网络请求失败|请求超时/);
      return true;
    }
  );
});
