import { Hono } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { chatRoute } from "./routes/chat.js";
import { historyRoute } from "./routes/history.js";
import { authRoute } from "./routes/auth.js";
import { memoryRoute } from "./routes/memory.js";
import { settingsRoute } from "./routes/settings.js";
import { remindersRoute } from "./routes/reminders.js";
import { eventsRoute } from "./routes/events.js";
import { ttsRoute } from "./routes/tts.js";
import { chatTasksRoute } from "./routes/chat-tasks.js";
import { getConversationCacheStats } from "./agent/chat-agent.js";
import { getSearchCacheStats } from "./tools/web-search.js";
import { getEventBusStats } from "./events/event-bus.js";
import { getTtsStats } from "./tts/tts-service.js";
import { transportStats } from "./channels/transport.js";
import { outboxStats } from "./channels/outbox-store.js";
import { proactiveStats } from "./channels/proactive-service.js";
import { logger } from "./logger.js";
import { config } from "./config.js";
import { isBearerTokenValid } from "./utils/auth.js";
import { isDownloadableGeneratedFile } from "./tools/generated-file-store.js";

export function createApp(options: { authToken?: string } = {}): Hono {
  const app = new Hono();
  const authToken = options.authToken ?? config.security.authToken;

  // CORS — 允许前端独立部署后跨域访问 API
  app.use(
    "*",
    cors({
      origin: (origin) => {
        // 允许所有来源（开发阶段），生产环境可通过 FRONTEND_ORIGIN 环境变量限制
        const allowed = process.env.FRONTEND_ORIGIN;
        if (allowed && allowed !== "*") {
          return origin && allowed.split(",").includes(origin) ? origin : null;
        }
        return origin ?? "*";
      },
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "X-User-Token"],
      exposeHeaders: ["X-Silver-Wolf-Agent", "Content-Disposition"],
      credentials: true,
      maxAge: 86400,
    })
  );

  app.use(
    "*",
    bodyLimit({
      maxSize: 16 * 1024 * 1024,
      onError: (c) => c.json({ error: "请求体过大，最多 16MB" }, 413),
    })
  );

  app.use("*", async (c, next) => {
    if (
      c.req.path === "/health" ||
      c.req.path === "/auth/status" ||
      c.req.path.startsWith("/chat") ||
      c.req.path.startsWith("/history") ||
      c.req.path.startsWith("/memory") ||
      c.req.path.startsWith("/settings") ||
      c.req.path.startsWith("/reminders") ||
      c.req.path.startsWith("/events") ||
      c.req.path.startsWith("/tts")
    ) {
      c.header("Cache-Control", "no-store");
    }
    await next();
    c.header("X-Silver-Wolf-Agent", "1");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Permissions-Policy", "camera=(), geolocation=()");
  });

  app.get("/auth/status", (c) => {
    const required = Boolean(authToken);
    return c.json({
      required,
      authenticated:
        !required ||
        isBearerTokenValid(
          c.req.header("Authorization"),
          authToken
        ),
    });
  });

  app.use("*", async (c, next) => {
    // 跳过认证相关路由
    if (c.req.path.startsWith("/auth")) {
      return await next();
    }
    
    const protectsChatApi = c.req.path.startsWith("/chat") && c.req.method !== "GET";
    // 任务接口是 GET 也会泄漏原始消息与回复，必须一并保护
    const protectsChatTasks = c.req.path.startsWith("/chat/tasks");
    const protectedRoute =
      protectsChatApi ||
      protectsChatTasks ||
      c.req.path.startsWith("/history") ||
      c.req.path.startsWith("/memory") ||
      c.req.path.startsWith("/settings") ||
      c.req.path.startsWith("/reminders");
    if (
      protectedRoute &&
      authToken &&
      !isBearerTokenValid(
        c.req.header("Authorization"),
        authToken
      )
    ) {
      c.header("WWW-Authenticate", 'Bearer realm="silver-wolf-agent"');
      return c.json({ error: "需要有效的访问令牌" }, 401);
    }
    await next();
  });

  app.get("/health", async (c) => {
    // 通道与出站统计依赖数据库；库不可用时降级为 null，健康检查本身不失败
    let outbox: Awaited<ReturnType<typeof outboxStats>> | null = null;
    let proactive: Awaited<ReturnType<typeof proactiveStats>> | null = null;
    try {
      outbox = await outboxStats();
    } catch {
      outbox = null;
    }
    try {
      proactive = await proactiveStats();
    } catch {
      proactive = null;
    }

    return c.json({
      status: "ok",
      character: "Silver Wolf",
      service: "silver-wolf-agent",
      caches: {
        conversations: getConversationCacheStats(),
        search: getSearchCacheStats(),
      },
      events: getEventBusStats(),
      tts: getTtsStats(),
      channels: transportStats(),
      outbox,
      proactive,
    });
  });
  app.route("/chat/tasks", chatTasksRoute);
  app.route("/chat", chatRoute);
  app.route("/history", historyRoute);
  app.route("/auth", authRoute);
  app.route("/memory", memoryRoute);
  app.route("/settings", settingsRoute);
  app.route("/reminders", remindersRoute);
  app.route("/events", eventsRoute);
  app.route("/tts", ttsRoute);

  // 技能生成文件的下载端点 —— 产物统一落在 data/generated/，供前端下载
  // 直接在本机用默认程序打开发送生成的文档（仅允许本机访问，防止局域网远程触发）
  app.get("/files/:name/open", (c) => {
    const host = (c.req.header("host") ?? "").split(":")[0].replace(/^\[|\]$/g, "");
    const isLocalHost =
      host === "localhost" ||
      host === "::1" ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (!isLocalHost) {
      return c.json({ error: "仅允许在本机或局域网内打开文件" }, 403);
    }
    const name = c.req.param("name");
    if (
      !name ||
      name !== decodeURIComponent(name) ||
      name.includes("/") ||
      name.includes("\\") ||
      name === "." ||
      name === ".."
    ) {
      return c.json({ error: "文件名不合法" }, 400);
    }
    const absolutePath = resolve(process.cwd(), "data", "generated", name);
    if (!existsSync(absolutePath) || !isDownloadableGeneratedFile(absolutePath)) {
      return c.json({ error: "文件不存在或已删除" }, 404);
    }
    try {
      // detached 启动系统默认程序（Word/WPS/浏览器），不阻塞请求
      spawn("cmd.exe", ["/c", "start", "", absolutePath], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
      const safeName = name.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>已打开</title><body style="font-family:system-ui,sans-serif;padding:24px"><p>已在本机打开：${safeName}</p><p style="color:#888">本页会自动关闭。</p><script>setTimeout(function(){window.close()},1000)</script>`
      );
    } catch (err) {
      return c.json(
        { error: `打开文件失败：${err instanceof Error ? err.message : String(err)}` },
        500
      );
    }
  });

  app.get("/files/:name", (c) => {
    const name = c.req.param("name");
    if (!name || name !== decodeURIComponent(name) || name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      return c.json({ error: "文件名不合法" }, 400);
    }
    try {
      const filePath = `./data/generated/${name}`;
      const content = readFileSync(filePath);
      return new Response(content, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        },
      });
    } catch {
      return c.json({ error: "文件不存在或已删除" }, 404);
    }
  });

  // 页面路由 —— 后端直接提供各前端页面（clean URL）
  // 必须放在 API 路由之后、serveStatic 之前，避免被静态回退误判。
  const servePage = (file: string) => (c: any) => {
    try {
      return c.html(readFileSync(`./public/${file}`, "utf-8"));
    } catch {
      return c.json({ error: "Not Found" }, 404);
    }
  };
  app.get("/", (c) => c.redirect("/landing", 302));
  app.get("/landing", servePage("landing.html"));
  app.get("/login", servePage("login.html"));
  app.get("/chat", servePage("index.html"));

  // 静态文件服务 —— 让后端也能直接提供前端页面
  // 注意：必须放在 API 路由之后、notFound 之前
  // 静态资源禁用缓存：确保前端代码改动后浏览器刷新必定拉取最新版本
  app.use("/*", async (c, next) => {
    await next();
    const path = c.req.path;
    if (
      path.startsWith("/scripts") ||
      path.startsWith("/styles") ||
      path.startsWith("/assets")
    ) {
      c.header("Cache-Control", "no-store");
    }
  });
  app.use("/*", serveStatic({ root: "./public" }));

  app.notFound((c) => {
    // 对于非 API 请求，回退到对话页 index.html（支持前端路由）
    const path = c.req.path;
    const isApiPath =
      path.startsWith("/api") ||
      path.startsWith("/chat") ||
      path.startsWith("/history") ||
      path.startsWith("/auth") ||
      path.startsWith("/memory") ||
      path.startsWith("/settings") ||
      path.startsWith("/reminders") ||
      path.startsWith("/events") ||
      path.startsWith("/tts") ||
      path.startsWith("/health");
    if (!isApiPath) {
      try {
        return c.html(readFileSync("./public/index.html", "utf-8"));
      } catch {
        // fallthrough
      }
    }
    return c.json({ error: "Not Found" }, 404);
  });
  app.onError((err, c) => {
    logger.error("server", "unhandled request error", {
      method: c.req.method,
      path: c.req.path,
      error: err.message,
    });
    return c.json({ error: "Internal Server Error" }, 500);
  });

  return app;
}
