/**
 * 本地文件读取能力回归测试
 *
 * 覆盖：路径白名单 / UNC / 危险文件、分页与行号、去重缓存、二进制拒绝、
 * GBK 解码、目录浏览、内容检索三种输出模式、glob 匹配、功能开关。
 */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  LocalFsError,
  isDeniedPath,
  isPathInside,
  reloadLocalFsSettings,
  resolveLocalPath,
} from "../src/tools/local-fs/paths.js";
import { clearReadState, readLocalFile } from "../src/tools/local-fs/read.js";
import { globToRegExp, listLocalDirectory, searchLocalFiles } from "../src/tools/local-fs/search.js";
import { beginLocalFsRequest, buildLocalFsTools, executeLocalFsTool } from "../src/tools/local-fs/index.js";

let root: string;
const originalRoots = process.env.LOCAL_FS_ROOTS;
const originalEnabled = process.env.LOCAL_FS_ENABLED;
const originalMaxBytes = process.env.LOCAL_FS_MAX_READ_BYTES;

before(() => {
  root = mkdtempSync(join(tmpdir(), "silver-wolf-local-fs-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "guide.md"),
    ["# 指南", "", "第一段：FileRead 设计要点。", "第二段：分页读取。", "第三段：权限模型。"].join("\n"),
    "utf-8"
  );
  writeFileSync(join(root, "docs", "notes.txt"), "alpha\nbeta\nFileRead 在这里\nGAMMA\n", "utf-8");
  // GBK 编码的“中文”
  writeFileSync(join(root, "gbk.txt"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]));
  writeFileSync(join(root, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  writeFileSync(join(root, ".env"), "SECRET=1\n", "utf-8");
  writeFileSync(join(root, "large.txt"), "x".repeat(8 * 1024), "utf-8");

  process.env.LOCAL_FS_ROOTS = root;
  process.env.LOCAL_FS_ENABLED = "true";
  process.env.LOCAL_FS_MAX_READ_BYTES = "4096";
  reloadLocalFsSettings();
  clearReadState();
});

after(() => {
  if (originalRoots === undefined) delete process.env.LOCAL_FS_ROOTS;
  else process.env.LOCAL_FS_ROOTS = originalRoots;
  if (originalEnabled === undefined) delete process.env.LOCAL_FS_ENABLED;
  else process.env.LOCAL_FS_ENABLED = originalEnabled;
  if (originalMaxBytes === undefined) delete process.env.LOCAL_FS_MAX_READ_BYTES;
  else process.env.LOCAL_FS_MAX_READ_BYTES = originalMaxBytes;
  reloadLocalFsSettings();
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // 忽略清理失败
  }
});

test("路径工具：前缀判断大小写不敏感", () => {
  const base = join(root, "docs");
  assert.equal(isPathInside(base, join(base, "guide.md")), true);
  if (process.platform === "win32") {
    assert.equal(isPathInside(base.toUpperCase(), join(base, "guide.md")), true);
  }
  assert.equal(isPathInside(base, join(root, "other.md")), false);
});

test("路径工具：危险文件与危险目录被标记", () => {
  assert.equal(isDeniedPath(join(root, ".env")), true);
  assert.equal(isDeniedPath(join(root, "server.pem")), true);
  assert.equal(isDeniedPath(join(root, ".git", "config")), true);
  assert.equal(isDeniedPath(join(root, "node_modules", "x.js")), true);
  assert.equal(isDeniedPath(join(root, "docs", "guide.md")), false);
});

test("读取：返回行号与文件信息", async () => {
  const result = await readLocalFile({ path: join(root, "docs", "guide.md") });
  assert.match(result, /【文件】/);
  assert.match(result, /共 5 行/);
  assert.match(result, /1\t# 指南/);
  assert.match(result, /3\t第一段：FileRead 设计要点。/);
});

test("读取：offset/limit 分页并给续读提示", async () => {
  const result = await readLocalFile({ path: join(root, "docs", "guide.md"), offset: 3, limit: 2 });
  assert.match(result, /第 3-4 行/);
  assert.match(result, /3\t第一段/);
  assert.match(result, /4\t第二段/);
  assert.doesNotMatch(result, /5\t第三段/);
  assert.match(result, /续读提示/);
  assert.match(result, /offset=5/);
});

test("读取：同区间重复读取返回未变化", async () => {
  const file = join(root, "docs", "notes.txt");
  const first = await readLocalFile({ path: file, offset: 1, limit: 2 });
  assert.match(first, /alpha/);
  const second = await readLocalFile({ path: file, offset: 1, limit: 2 });
  assert.match(second, /【文件未变化】/);
});

test("读取：GBK 编码自动识别", async () => {
  const result = await readLocalFile({ path: join(root, "gbk.txt") });
  assert.match(result, /编码 GBK/);
  assert.match(result, /中文/);
});

test("读取：二进制文件被拒绝", async () => {
  await assert.rejects(
    () => readLocalFile({ path: join(root, "binary.bin") }),
    (error: unknown) => error instanceof LocalFsError && /不支持读取二进制文件/.test((error as Error).message)
  );
});

test("读取：大文件未指定 offset 时拒绝并提示分页", async () => {
  const result = await readLocalFile({ path: join(root, "large.txt"), offset: 1, limit: 5 });
  assert.match(result, /xxxxx/);
  await assert.rejects(
    () => readLocalFile({ path: join(root, "large.txt") }),
    (error: unknown) => error instanceof LocalFsError && /文件过大/.test((error as Error).message)
  );
});

test("读取：文件不存在时给出相似文件提示", async () => {
  await assert.rejects(
    () => readLocalFile({ path: join(root, "docs", "guidx.md") }),
    (error: unknown) =>
      error instanceof LocalFsError && /文件不存在/.test((error as Error).message) && /guide\.md/.test((error as Error).message)
  );
});

test("安全：白名单外的路径被拒绝", () => {
  assert.throws(
    () => resolveLocalPath(join(homedir(), "silver-wolf-not-allowed.txt")),
    (error: unknown) => error instanceof LocalFsError && /不在允许读取的目录内/.test((error as Error).message)
  );
});

test("安全：UNC 路径与危险文件被拒绝", () => {
  assert.throws(
    () => resolveLocalPath("\\\\server\\share\\secret.md"),
    (error: unknown) => error instanceof LocalFsError && /UNC/.test((error as Error).message)
  );
  assert.throws(
    () => resolveLocalPath(join(root, ".env")),
    (error: unknown) => error instanceof LocalFsError && /受保护内容/.test((error as Error).message)
  );
});

test("目录：list_dir 列出内容并隐藏受保护文件", async () => {
  const result = await listLocalDirectory({ path: root, depth: 2 });
  assert.match(result, /docs\//);
  assert.match(result, /guide\.md/);
  assert.match(result, /已隐藏 \d+ 项受保护内容/);
  assert.doesNotMatch(result, /SECRET=1/);
});

test("检索：content 模式返回文件:行号", async () => {
  const result = await searchLocalFiles({ pattern: "FileRead", path: root });
  assert.match(result, /匹配 \d+ 处/);
  assert.match(result, /notes\.txt:3:/);
});

test("检索：count / files_with_matches / 忽略大小写 / glob", async () => {
  const count = await searchLocalFiles({ pattern: "FileRead", path: root, output_mode: "count" });
  assert.match(count, /notes\.txt: \d+/);

  const files = await searchLocalFiles({ pattern: "FileRead", path: root, output_mode: "files_with_matches" });
  assert.match(files, /notes\.txt/);
  assert.doesNotMatch(files, /:3:/);

  const insensitive = await searchLocalFiles({ pattern: "gamma", path: root, ignore_case: true });
  assert.match(insensitive, /GAMMA/);

  const globbed = await searchLocalFiles({ pattern: "FileRead", path: root, glob: "*.md" });
  assert.match(globbed, /guide\.md/);
  assert.doesNotMatch(globbed, /notes\.txt/);
});

test("检索：非法正则按字面量处理", async () => {
  const result = await searchLocalFiles({ pattern: "guide.md (草稿", path: root });
  assert.match(result, /没有找到匹配内容|表达式非法/);
});

test("glob 匹配：** 与 * 语义", () => {
  const all = globToRegExp("**/*.md");
  assert.equal(all.test("docs/guide.md"), true);
  assert.equal(all.test("guide.md"), true);
  assert.equal(all.test("docs/guide.txt"), false);
  const flat = globToRegExp("*.md");
  assert.equal(flat.test("guide.md"), true);
  assert.equal(flat.test("docs/guide.md"), false);
});

test("工具层：schema 已注册且可以执行", async () => {
  const tools = buildLocalFsTools();
  assert.deepEqual(
    tools.map((tool) => tool.function.name).sort(),
    ["list_dir", "read_file", "search_files"]
  );
  const result = await executeLocalFsTool("read_file", { path: join(root, "docs", "guide.md"), limit: 2 });
  assert.match(result, /# 指南/);
});

test("工具预算按请求隔离", async () => {
  const requestA = beginLocalFsRequest(1);
  const requestB = beginLocalFsRequest(1);
  const args = { path: join(root, "docs", "guide.md"), limit: 1 };

  await executeLocalFsTool("read_file", args, undefined, requestA);
  await assert.rejects(
    () => executeLocalFsTool("read_file", args, undefined, requestA),
    /达到上限/
  );
  await executeLocalFsTool("read_file", args, undefined, requestB);
});

test("功能开关：关闭后工具为空且执行报错", async () => {
  process.env.LOCAL_FS_ENABLED = "false";
  reloadLocalFsSettings();
  try {
    assert.equal(buildLocalFsTools().length, 0);
    await assert.rejects(
      () => executeLocalFsTool("read_file", { path: join(root, "docs", "guide.md") }),
      (error: unknown) => error instanceof LocalFsError && /已被停用/.test((error as Error).message)
    );
  } finally {
    process.env.LOCAL_FS_ENABLED = "true";
    reloadLocalFsSettings();
  }
});