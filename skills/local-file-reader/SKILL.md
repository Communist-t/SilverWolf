---
name: local-file-reader
description: >-
  本地文件读取技能（只读）。通过 list_dir / read_file / search_files 浏览目录、
  按行号分页读取文本、正则检索内容，用于阅读本地文档、笔记与代码库。
official: false
version: 1.0.0
---

# 本地文件读取

## 概述

让银狼能真实读取本机文件，而不是凭空猜测。只读，不写入、不删除。
设计参考 `claude-code-deep-dive` 的 FileRead / Glob / Grep 工具与权限模型。

## 安全边界

- 只能读取 `.env` 中 `LOCAL_FS_ROOTS` 列出的根目录（`;` 或 `,` 分隔）；目录外一律拒绝。
- 拒绝 UNC 网络路径（`\\server\share`）与 Windows 设备路径。
- realpath 规范化后再做前缀校验，防止 `..` 与符号链接逃逸。
- 受保护内容一律拒绝：`.env*`、`*.pem` / `*.key` 等密钥、`id_rsa*`、`.git`、`.ssh`、`node_modules`。
- 单文件默认上限 256 KB（`LOCAL_FS_MAX_READ_BYTES`），二进制文件直接拒绝。
- 每轮对话最多 20 次调用（`LOCAL_FS_MAX_CALLS_PER_REQUEST`），防止反复空转。

## 工具

### list_dir

列出目录内容，默认只看一层（`depth` 1-3），跳过受保护条目。

### read_file

按行区间读取文本，返回行号：

- `offset`：起始行号（1 起始）
- `limit`：本次最多读多少行（默认 2000，最大 5000）
- 自动识别 UTF-8 / GBK；同一文件同区间且未修改时返回“文件未变化”，避免重复传输
- 文件不存在时给出同目录相似文件名

### search_files

正则（或字面量）搜索内容：

- `output_mode`：`content`（匹配行+行号，可带 `context_lines` 上下文）、`files_with_matches`、`count`
- `glob`：文件名过滤，如 `*.md`、`**/*.ts`
- `ignore_case` / `head_limit` 控制匹配范围与数量

## 推荐用法

1. 先 `list_dir` 看目录结构，确认要读哪些文件；
2. 文档多时先 `search_files` 定位关键字，拿到文件与行号；
3. 再用 `read_file` 按行号精读，避免整文件读取浪费上下文；
4. 引用内容时给出行号区间，并如实说明读取失败的真实原因。

## 配置

```bash
LOCAL_FS_ENABLED=true
LOCAL_FS_ROOTS=D:\my-project\SilverWolf\silver-wolf-agent;D:\copyofthefile\claude-code-deep-dive-main
LOCAL_FS_MAX_READ_BYTES=262144
LOCAL_FS_MAX_CALLS_PER_REQUEST=20
```