import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { executeSkill } from "../src/tools/skill-executor.js";

let root: string;
let outside: string;
const originalRoots = process.env.GENERATED_FS_ROOTS;

before(() => {
  root = mkdtempSync(join(tmpdir(), "silver-wolf-generated-root-"));
  outside = mkdtempSync(join(tmpdir(), "silver-wolf-generated-outside-"));
  process.env.GENERATED_FS_ROOTS = root;
});

after(() => {
  if (originalRoots === undefined) delete process.env.GENERATED_FS_ROOTS;
  else process.env.GENERATED_FS_ROOTS = originalRoots;
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

function generatedPath(result: string): string {
  const match = result.match(/文件路径：([^\r\n]+)/);
  assert.ok(match, `工具结果缺少文件路径：${result}`);
  return match[1];
}

test("同名文件生成新版本，不覆盖原文件", async () => {
  const first = await executeSkill("write_markdown", {
    directory: root,
    filename: "report.md",
    content: "原始内容",
  });
  const second = await executeSkill("write_markdown", {
    directory: root,
    filename: "report.md",
    content: "新版内容",
  });

  const firstPath = generatedPath(first);
  const secondPath = generatedPath(second);
  assert.notEqual(secondPath, firstPath);
  assert.equal(readFileSync(firstPath, "utf-8"), "原始内容");
  assert.equal(readFileSync(secondPath, "utf-8"), "新版内容");
});

test("拒绝写入允许根目录之外的位置，且不产生目标文件", async () => {
  await assert.rejects(
    () => executeSkill("write_markdown", {
      directory: outside,
      filename: "blocked.md",
      content: "不应写入",
    }),
    /不在允许写入的目录内/
  );
  assert.equal(existsSync(join(outside, "blocked.md")), false);
});

test("DOCX 同样通过版本化产物发布", async () => {
  const first = await executeSkill("create_docx", {
    directory: root,
    filename: "contract.docx",
    title: "第一版",
    content: "第一版正文",
  });
  const second = await executeSkill("create_docx", {
    directory: root,
    filename: "contract.docx",
    title: "第二版",
    content: "第二版正文",
  });

  const firstPath = generatedPath(first);
  const secondPath = generatedPath(second);
  assert.notEqual(secondPath, firstPath);
  assert.equal(readFileSync(firstPath).subarray(0, 2).toString(), "PK");
  assert.equal(readFileSync(secondPath).subarray(0, 2).toString(), "PK");
});

test("并发同名写入也能分配唯一版本", async () => {
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) => executeSkill("write_markdown", {
      directory: root,
      filename: "concurrent.md",
      content: `版本-${index}`,
    }))
  );
  const paths = results.map(generatedPath);
  assert.equal(new Set(paths).size, 6);
  for (const path of paths) {
    assert.match(readFileSync(path, "utf-8"), /^版本-\d$/);
  }
});

test("拒绝通过符号链接逃逸写入根目录", async () => {
  const link = join(root, "escape");
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    () => executeSkill("write_markdown", {
      directory: link,
      filename: "escape.md",
      content: "不应写入",
    }),
    /不在允许写入的目录内/
  );
  assert.equal(existsSync(join(outside, "escape.md")), false);
});
