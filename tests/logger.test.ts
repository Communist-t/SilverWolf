import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logger } from "../src/logger.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "silverwolf-log-"));
}

function appFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith("app-")).sort();
}

function auditFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith("audit-")).sort();
}

function readAppLines(dir: string): string[] {
  return appFiles(dir).flatMap((name) =>
    readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean)
  );
}

function resetLogEnv(): void {
  delete process.env.LOG_DIR;
  delete process.env.LOG_FILE_ENABLED;
  delete process.env.LOG_MAX_FILE_BYTES;
  delete process.env.LOG_RETENTION_DAYS;
}

// 清理逻辑每天只跑一次，这条必须放在最前面，否则会被后续用例的写入抢先置位
test("超过保留期的日志文件会被清理", () => {
  const dir = tempDir();
  process.env.LOG_DIR = dir;
  process.env.LOG_FILE_ENABLED = "true";
  process.env.LOG_RETENTION_DAYS = "1";
  try {
    const stale = join(dir, "app-2020-01-01.log");
    const staleAudit = join(dir, "audit-2020-01-01.jsonl");
    writeFileSync(stale, "stale\n", "utf8");
    writeFileSync(staleAudit, "stale\n", "utf8");
    const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(stale, old, old);
    utimesSync(staleAudit, old, old);

    logger.info("test", "cleanup trigger");

    assert.equal(existsSync(stale), false, "过期 app 日志应被删除");
    assert.equal(existsSync(staleAudit), false, "过期 audit 日志应被删除");
    assert.equal(appFiles(dir).length, 1, "当天日志应保留");
  } finally {
    resetLogEnv();
  }
});

test("info 日志写入 app 文本文件并脱敏敏感字段", () => {
  const dir = tempDir();
  process.env.LOG_DIR = dir;
  process.env.LOG_FILE_ENABLED = "true";
  process.env.LOG_RETENTION_DAYS = "0";
  try {
    logger.info("test", "hello file sink", {
      userId: "u-1",
      apiKey: "sk-abcdefgh12345678",
      note: "Bearer abcdefghijklmnop",
    });

    const lines = readAppLines(dir);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /INFO \[test\] hello file sink/);
    assert.match(lines[0]!, /"userId":"u-1"/);
    assert.match(lines[0]!, /\[REDACTED\]/);
    assert.doesNotMatch(lines[0]!, /sk-abcdefgh12345678/);
    assert.doesNotMatch(lines[0]!, /Bearer abcdefghijklmnop/);
  } finally {
    resetLogEnv();
  }
});

test("audit 每条动作一行 JSONL，字段可解析且已脱敏", () => {
  const dir = tempDir();
  process.env.LOG_DIR = dir;
  process.env.LOG_FILE_ENABLED = "true";
  process.env.LOG_RETENTION_DAYS = "0";
  try {
    logger.audit("tool", "tool.start", {
      name: "weather",
      password: "p@ssw0rd",
      note: "Bearer abcdefghijklmnop",
    });

    const files = auditFiles(dir);
    assert.equal(files.length, 1);
    const lines = readFileSync(join(dir, files[0]!), "utf8").split("\n").filter(Boolean);
    assert.equal(lines.length, 1);

    const entry = JSON.parse(lines[0]!) as {
      ts: string;
      scope: string;
      action: string;
      meta: Record<string, unknown>;
    };
    assert.ok(entry.ts);
    assert.equal(entry.scope, "tool");
    assert.equal(entry.action, "tool.start");
    assert.equal(entry.meta.name, "weather");
    assert.equal(entry.meta.password, "[REDACTED]");
    assert.doesNotMatch(String(entry.meta.note), /abcdefghijklmnop/);
  } finally {
    resetLogEnv();
  }
});

test("超出单文件上限时轮转出带序号的文件", () => {
  const dir = tempDir();
  process.env.LOG_DIR = dir;
  process.env.LOG_FILE_ENABLED = "true";
  process.env.LOG_MAX_FILE_BYTES = "160";
  process.env.LOG_RETENTION_DAYS = "0";
  try {
    for (let index = 0; index < 8; index += 1) {
      logger.info("test", `rotation line ${index}`, { payload: "x".repeat(80) });
    }

    const files = appFiles(dir);
    assert.ok(files.length > 1, `应轮转出多个文件，实际 ${files.join(", ")}`);
    assert.ok(
      files.some((name) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(name)),
      "应保留无序号的首个文件"
    );
    assert.ok(
      files.some((name) => /^app-\d{4}-\d{2}-\d{2}\.1\.log$/.test(name)),
      "应轮转出 .1 序号文件"
    );
    const total = readAppLines(dir).length;
    assert.equal(total, 8, "轮转不能丢日志");
  } finally {
    resetLogEnv();
  }
});

test("LOG_FILE_ENABLED=false 时只输出控制台，不落盘", () => {
  const dir = tempDir();
  process.env.LOG_DIR = dir;
  process.env.LOG_FILE_ENABLED = "false";
  try {
    logger.info("test", "console only");
    logger.audit("test", "should.not.persist");
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    resetLogEnv();
  }
});
