/**
 * 银狼 Agent 服务入口
 *
 * 启动方式：
 *   npm run dev   # 开发模式
 *   npm start     # 生产模式
 */

import { serve } from "@hono/node-server";
import { config, validateConfig } from "./config.js";
import { logger, describeLogSink } from "./logger.js";

async function startServer(): Promise<void> {
  const { closeDatabase, initDatabase } = await import("./db/conversation-store.js");

  // 初始化 PostgreSQL schema
  try {
    await initDatabase();
  } catch (error) {
    logger.error("startup", "database initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    await closeDatabase();
    throw error;
  }

  // 上次进程退出留下的长任务标记为 interrupted（前端可一键续跑）
  try {
    const { markOrphanTasksInterrupted } = await import("./agent/task-store.js");
    await markOrphanTasksInterrupted();
  } catch (error) {
    logger.warn("startup", "mark orphan tasks failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  let createApp: typeof import("./app.js").createApp;
  let abortAllActiveRequests: typeof import("./routes/chat.js").abortAllActiveRequests;
  let startScheduler: typeof import("./reminders/reminder-scheduler.js").startScheduler;
  let stopScheduler: typeof import("./reminders/reminder-scheduler.js").stopScheduler;
  let startOutboxDispatcher: typeof import("./channels/outbox-dispatcher.js").startOutboxDispatcher;
  let stopOutboxDispatcher: typeof import("./channels/outbox-dispatcher.js").stopOutboxDispatcher;
  try {
    [{ createApp }, { abortAllActiveRequests }, { startScheduler, stopScheduler }, { startOutboxDispatcher, stopOutboxDispatcher }] =
      await Promise.all([
        import("./app.js"),
        import("./routes/chat.js"),
        import("./reminders/reminder-scheduler.js"),
        import("./channels/outbox-dispatcher.js"),
      ]);
  } catch (error) {
    await closeDatabase();
    throw error;
  }

  // 启动提醒调度器（到期提醒 + 主动关怀扫描）
  try {
    startScheduler();
  } catch (error) {
    logger.warn("startup", "reminder scheduler failed to start", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // 启动离线消息补发调度器（outbox pending 消息重投）
  try {
    startOutboxDispatcher();
  } catch (error) {
    logger.warn("startup", "outbox dispatcher failed to start", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  let app: ReturnType<typeof createApp>;
  try {
    app = createApp();
  } catch (error) {
    await closeDatabase();
    throw error;
  }

  let startupModel = {
    model: "未配置",
    baseURL: "",
  };
  try {
    const { getActiveLlmModelConfig } = await import("./llm/model-configs.js");
    const activeModel = await getActiveLlmModelConfig();
    startupModel = {
      model: activeModel.model,
      baseURL: activeModel.baseURL,
    };
  } catch (error) {
    logger.warn("startup", "active model not ready", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const logSink = describeLogSink();
  const apiBase = `http://${config.server.host}:${config.server.port}`;
  logger.info("startup", "银狼 Agent 启动中（API 服务）", {
    model: startupModel.model,
    listen: `${config.server.host}:${config.server.port}`,
    api: apiBase,
    health: `${apiBase}/health`,
    chat: `POST ${apiBase}/chat/stream`,
  });
  logger.info("startup", "server configuration", {
    model: startupModel.model,
    baseURL: startupModel.baseURL,
    host: config.server.host,
    port: config.server.port,
    logLevel: config.logging.level,
    logSink,
    authEnabled: Boolean(config.security.authToken),
    llmProxyEnabled: Boolean(config.llm.proxyURL),
    webSearchProvider: process.env.WEB_SEARCH_PROVIDER ?? "auto",
    tavilyEnabled: Boolean(process.env.TAVILY_API_KEY),
    braveEnabled: Boolean(process.env.BRAVE_SEARCH_API_KEY),
    webSearchProxyEnabled: Boolean(
      process.env.WEB_SEARCH_PROXY_URL || config.llm.proxyURL
    ),
  });
  logger.audit("app", "app.startup", {
    pid: process.pid,
    node: process.version,
    host: config.server.host,
    port: config.server.port,
    model: startupModel.model,
    logFileEnabled: logSink.enabled,
    logDirectory: logSink.directory,
  });
  if (
    !["127.0.0.1", "localhost", "::1"].includes(config.server.host) &&
    !config.security.authToken
  ) {
    logger.warn("startup", "service is exposed without application authentication", {
      host: config.server.host,
      hint: "公网或局域网部署请配置 APP_AUTH_TOKEN 和 HTTPS",
    });
  }

  let server: ReturnType<typeof serve>;
  try {
    server = serve({
      fetch: app.fetch,
      hostname: config.server.host,
      port: config.server.port,
    });
  } catch (error) {
    await closeDatabase();
    throw error;
  }

  server.on("error", async (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      logger.error("startup", "port already in use", {
        port: config.server.port,
        host: config.server.host,
        hint: `请关闭占用进程，或使用 PORT=${config.server.port + 1} npm run dev`,
      });
      await closeDatabase().catch(() => undefined);
      // 不退出的话，调度器/连接池会让进程既不监听也不结束，变成僵尸进程
      process.exit(1);
    }
    logger.error("startup", "server failed", { error: error.message });
    await closeDatabase().catch(() => undefined);
    process.exit(1);
  });

  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    const abortedRequests = abortAllActiveRequests();
    try {
      const { abortAllTasks } = await import("./agent/task-runner.js");
      const abortedTasks = abortAllTasks();
      logger.info("shutdown", "aborted running tasks", { abortedTasks });
    } catch {
      // 任务模块未加载过，忽略
    }
    logger.info("shutdown", "graceful shutdown started", {
      signal,
      abortedRequests,
    });

    const forceTimer = setTimeout(async () => {
      logger.error("shutdown", "graceful shutdown timed out, forcing exit");
      // SSE 长连接会让 server.close() 永远等不到回调，这里先把收尾工作补上再退出
      try {
        stopScheduler();
        stopOutboxDispatcher();
      } catch {
        // 退出路径上不再抛错
      }
      await closeDatabase().catch(() => undefined);
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    server.close(async (error) => {
      clearTimeout(forceTimer);
      if (error) {
        logger.error("shutdown", "server close failed", { error: error.message });
        process.exitCode = 1;
      }
      try {
        stopScheduler();
        stopOutboxDispatcher();
      } catch (e) {
        logger.warn("shutdown", "stop scheduler failed", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
      await closeDatabase();
      logger.info("shutdown", "graceful shutdown completed");
      logger.audit("app", "app.shutdown", { signal, code: process.exitCode ?? 0 });
    });
  }

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

/** 进程级异常也要留痕：没有这条，崩溃就只剩控制台一闪而过。日志是同步写，写完再退出。 */
function installProcessDiagnostics(): void {
  process.on("uncaughtException", (error) => {
    logger.error("process", "uncaught exception", {
      error: error?.message,
      stack: error?.stack,
    });
    logger.audit("process", "process.uncaughtException", {
      error: error?.message,
      name: error?.name,
    });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    logger.error("process", "unhandled rejection", {
      error: message,
      stack: reason instanceof Error ? reason.stack : undefined,
    });
    logger.audit("process", "process.unhandledRejection", { error: message });
  });
  process.on("exit", (code) => {
    logger.audit("process", "process.exit", { code, pid: process.pid });
  });
}

async function main(): Promise<void> {
  installProcessDiagnostics();
  try {
    validateConfig();
  } catch (error) {
    logger.error("startup", "invalid configuration", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
    return;
  }

  try {
    await startServer();
  } catch (error) {
    logger.error("startup", "server initialization failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  }
}

void main();
