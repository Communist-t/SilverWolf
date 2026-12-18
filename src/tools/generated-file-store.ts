import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

import { logger } from "../logger.js";

export interface GeneratedArtifact {
  path: string;
  size: number;
}

interface OutputLocation {
  directory: string;
  fileName: string;
}

function defaultOutputDir(): string {
  const directory = resolve(process.cwd(), "data", "generated");
  mkdirSync(directory, { recursive: true });
  return directory;
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}

function configuredOutputRoots(): string[] {
  const configured = (process.env.GENERATED_FS_ROOTS ?? "")
    .split(/[;,]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => resolve(item));
  return [...new Set([defaultOutputDir(), ...configured])];
}

/** 在创建用户目录之前先做词法白名单校验，创建后再用 realpath 防符号链接逃逸。 */
function resolveOutputLocation(directory: string | undefined, filename: string): OutputLocation {
  const rawName = String(filename ?? "").trim();
  if (!rawName) throw new Error("文件名不能为空");
  if (
    rawName === "." ||
    rawName === ".." ||
    rawName.includes("\0") ||
    /[\\/]/.test(rawName) ||
    basename(rawName) !== rawName
  ) {
    throw new Error("文件名不能包含目录分隔符，请只传文件名（如 hello.md）");
  }

  const baseDir = directory?.trim() || defaultOutputDir();
  const parts = baseDir.split(/[\\/]/).filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new Error("目录不能包含 '..' 路径穿越");
  }
  const candidate = isAbsolute(baseDir)
    ? resolve(baseDir)
    : resolve(defaultOutputDir(), baseDir);
  const roots = configuredOutputRoots();
  if (!roots.some((root) => isPathInside(root, candidate))) {
    throw new Error("目标目录不在允许写入的目录内，请使用 data/generated 或 GENERATED_FS_ROOTS 中的目录");
  }

  mkdirSync(candidate, { recursive: true });
  const canonicalDirectory = realpathSync(candidate);
  const canonicalRoots = roots.map((root) => {
    mkdirSync(root, { recursive: true });
    return realpathSync(root);
  });
  if (!canonicalRoots.some((root) => isPathInside(root, canonicalDirectory))) {
    throw new Error("目标目录不在允许写入的目录内（符号链接已解析）");
  }
  return { directory: canonicalDirectory, fileName: rawName };
}

/**
 * 在受控目录写临时文件，校验后通过硬链接发布。
 * linkSync 在目标已存在时失败，因此不存在 rename 覆盖旧文件的竞态窗口。
 */
export async function produceGeneratedFile(
  directory: string | undefined,
  filename: string,
  writer: (temporaryPath: string) => Promise<void>,
  options: { allowEmpty?: boolean } = {}
): Promise<GeneratedArtifact> {
  const location = resolveOutputLocation(directory, filename);
  const temporaryPath = join(
    location.directory,
    `.${location.fileName}.${randomUUID()}.tmp`
  );
  try {
    await writer(temporaryPath);
    const stat = statSync(temporaryPath);
    if (!stat.isFile() || (!options.allowEmpty && stat.size === 0)) {
      throw new Error("生成产物为空或不是有效文件，已取消发布");
    }

    const extension = extname(location.fileName);
    const stem = location.fileName.slice(0, location.fileName.length - extension.length);
    for (let version = 0; version < 10_000; version += 1) {
      const candidateName = version === 0
        ? location.fileName
        : `${stem}-${version}${extension}`;
      const candidatePath = join(location.directory, candidateName);
      try {
        linkSync(temporaryPath, candidatePath);
        logger.audit("artifact", "artifact.published", {
          directory: location.directory,
          fileName: candidateName,
          size: stat.size,
          version,
        });
        return { path: candidatePath, size: stat.size };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    throw new Error("无法分配新的产物版本名，请清理历史产物后重试");
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

/** 只有默认 data/generated 下的产物能通过现有 /files/:name 端点下载。 */
export function isDownloadableGeneratedFile(path: string): boolean {
  const root = realpathSync(defaultOutputDir());
  return dirname(resolve(path)) === root;
}
