import assert from "node:assert/strict";
import { test } from "node:test";
import { assertSafeModelBaseUrl, UnsafeBaseUrlError } from "../src/routes/settings-guard.js";

test("拒绝云元数据地址", async () => {
  await assert.rejects(
    () => assertSafeModelBaseUrl("http://169.254.169.254/latest/meta-data/"),
    (error) => error instanceof UnsafeBaseUrlError && /元数据|内网/.test(error.message)
  );
});

test("默认拒绝回环与内网地址（本地模型需显式开启）", async () => {
  const previous = process.env.LLM_ALLOW_PRIVATE_BASE_URL;
  delete process.env.LLM_ALLOW_PRIVATE_BASE_URL;
  try {
    await assert.rejects(
      () => assertSafeModelBaseUrl("http://127.0.0.1:11434/v1"),
      (error) => error instanceof UnsafeBaseUrlError && /内网|LLM_ALLOW_PRIVATE_BASE_URL/.test(error.message)
    );
    await assert.rejects(
      () => assertSafeModelBaseUrl("http://192.168.1.10:8080/v1"),
      (error) => error instanceof UnsafeBaseUrlError
    );
  } finally {
    if (previous === undefined) delete process.env.LLM_ALLOW_PRIVATE_BASE_URL;
    else process.env.LLM_ALLOW_PRIVATE_BASE_URL = previous;
  }
});

test("开启 LLM_ALLOW_PRIVATE_BASE_URL 后允许本地模型，但仍拒绝链路本地地址", async () => {
  const previous = process.env.LLM_ALLOW_PRIVATE_BASE_URL;
  process.env.LLM_ALLOW_PRIVATE_BASE_URL = "true";
  try {
    await assert.doesNotReject(() => assertSafeModelBaseUrl("http://127.0.0.1:11434/v1"));
    await assert.rejects(
      () => assertSafeModelBaseUrl("http://169.254.169.254/"),
      (error) => error instanceof UnsafeBaseUrlError
    );
  } finally {
    if (previous === undefined) delete process.env.LLM_ALLOW_PRIVATE_BASE_URL;
    else process.env.LLM_ALLOW_PRIVATE_BASE_URL = previous;
  }
});

test("拒绝非 http(s) 协议与带凭据的地址", async () => {
  await assert.rejects(() => assertSafeModelBaseUrl("file:///etc/passwd"), UnsafeBaseUrlError);
  await assert.rejects(() => assertSafeModelBaseUrl("ftp://example.com/v1"), UnsafeBaseUrlError);
  await assert.rejects(
    () => assertSafeModelBaseUrl("https://user:pass@example.com/v1"),
    UnsafeBaseUrlError
  );
});

test("公网地址可以通过校验", async () => {
  await assert.doesNotReject(() => assertSafeModelBaseUrl("https://8.8.8.8/v1"));
});