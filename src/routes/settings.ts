import { Hono } from "hono";
import type { Context } from "hono";
import OpenAI from "openai";
import { HttpsProxyAgent } from "https-proxy-agent";
import { config } from "../config.js";
import {
  createLlmModelConfig,
  deepSeekTemplate,
  compatibleModelTemplate,
  deleteLlmModelConfig,
  getActiveLlmModelConfig,
  getLlmModelConfig,
  listLlmModelConfigs,
  setActiveLlmModelConfig,
  toPublicModelConfig,
  updateLlmModelConfig,
  validateLlmModelInput,
  type UpsertLlmModelInput,
  type PublicLlmModelConfig,
} from "../llm/model-configs.js";
import { logger } from "../logger.js";
import { listSkills } from "../tools/skill-manager.js";
import { assertSafeModelBaseUrl, authorizeSettings, UnsafeBaseUrlError } from "./settings-guard.js";
import {
  getTtsEnginePreference,
  setTtsEnginePreference,
  isTtsEngineId,
  listTtsEngines,
} from "../tts/tts-settings.js";

export const settingsRoute = new Hono();

function parseModelInput(payload: Record<string, unknown>): UpsertLlmModelInput {
  return {
    label: typeof payload.label === "string" ? payload.label : "",
    provider: typeof payload.provider === "string" ? payload.provider : undefined,
    baseURL: typeof payload.baseURL === "string" ? payload.baseURL : "",
    model: typeof payload.model === "string" ? payload.model : "",
    apiKey: typeof payload.apiKey === "string" ? payload.apiKey : "",
  };
}

function parsePartialModelInput(
  payload: Record<string, unknown>
): Partial<UpsertLlmModelInput> {
  return {
    ...(typeof payload.label === "string" ? { label: payload.label } : {}),
    ...(typeof payload.provider === "string" ? { provider: payload.provider } : {}),
    ...(typeof payload.baseURL === "string" ? { baseURL: payload.baseURL } : {}),
    ...(typeof payload.model === "string" ? { model: payload.model } : {}),
    ...(typeof payload.apiKey === "string" ? { apiKey: payload.apiKey } : {}),
  };
}

function parseModelTestInput(payload: Record<string, unknown>): UpsertLlmModelInput & {
  modelId?: string;
} {
  return {
    ...parseModelInput(payload),
    modelId: typeof payload.modelId === "string" ? payload.modelId : undefined,
  };
}

function safeModelTestError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/sk-[A-Za-z0-9_-]+/g, "sk-***")
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer ***")
    .slice(0, 240);
}

/** 模型配置是全局的，写操作与连通性测试都要过身份闸 */
async function denySettingsMutation(c: Context) {
  const denial = await authorizeSettings(c);
  return denial ? c.json({ error: denial.error }, denial.status) : null;
}

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

settingsRoute.get("/models", async (c) => {
  const models = (await listLlmModelConfigs()).map(toPublicModelConfig);
  let activeModel: PublicLlmModelConfig | null = null;
  try {
    activeModel = toPublicModelConfig(await getActiveLlmModelConfig());
  } catch {
    // 没有可用的已激活模型配置
  }
  return c.json({
    activeModel,
    models,
    templates: {
      deepseek: deepSeekTemplate(),
      compatible: compatibleModelTemplate(),
    },
  });
});

settingsRoute.get("/skills", (c) => {
  return c.json({
    skills: listSkills().map((skill) => ({
      ...skill,
      status: "online",
      builtIn: true,
    })),
  });
});

// ── TTS 引擎选择（同级选项，不做自动降级） ────────────────

settingsRoute.get("/tts", async (c) => {
  const engine = await getTtsEnginePreference();
  return c.json({ engine, engines: listTtsEngines() });
});

settingsRoute.put("/tts", async (c) => {
  const denied = await denySettingsMutation(c);
  if (denied) return denied;
  const payload = await c.req.json<{ engine?: unknown }>().catch(() => null);
  if (!payload || !isTtsEngineId(payload.engine)) {
    return c.json({ error: "engine 必须是 cosyvoice / minimax / edge 之一" }, 400);
  }
  await setTtsEnginePreference(payload.engine);
  logger.info("settings", "tts engine changed", { engine: payload.engine });
  return c.json({ engine: payload.engine, engines: listTtsEngines() });
});

settingsRoute.post("/models/test", async (c) => {
  const denied = await denySettingsMutation(c);
  if (denied) return denied;
  try {
    const input = parseModelTestInput(await c.req.json<Record<string, unknown>>());
    const savedModel = input.modelId ? await getLlmModelConfig(input.modelId) : null;
    // 只有目标地址与已保存配置一致时，才允许复用库里的 API Key；
    // 否则等于"拿你的真钥匙去开别人家的门"，直接拒绝。
    const storedKey = savedModel?.apiKey ?? "";
    const reuseStoredKey =
      savedModel !== null &&
      normalizeBaseUrl(input.baseURL) === normalizeBaseUrl(savedModel.baseURL);
    const resolvedInput: UpsertLlmModelInput = {
      label: input.label || "模型测试",
      provider: input.provider,
      baseURL: input.baseURL,
      model: input.model,
      apiKey: input.apiKey.trim() || (reuseStoredKey ? storedKey : ""),
    };
    if (!resolvedInput.apiKey) {
      return c.json(
        { error: "测试新地址时必须重新填写 API Key（不会复用已保存的密钥）" },
        400
      );
    }
    try {
      await assertSafeModelBaseUrl(resolvedInput.baseURL);
    } catch (err) {
      if (err instanceof UnsafeBaseUrlError) return c.json({ error: err.message }, 400);
      throw err;
    }
    const errors = validateLlmModelInput(resolvedInput);
    if (errors.length > 0) return c.json({ error: errors.join("；") }, 400);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const client = new OpenAI({
        apiKey: resolvedInput.apiKey.trim(),
        baseURL: resolvedInput.baseURL.trim(),
        httpAgent: config.llm.proxyURL
          ? new HttpsProxyAgent(config.llm.proxyURL)
          : undefined,
      });
      const response = await client.chat.completions.create(
        {
          model: resolvedInput.model.trim(),
          messages: [
            {
              role: "user",
              content: "ping",
            },
          ],
          temperature: 0,
          max_tokens: 4,
        },
        { signal: controller.signal }
      );
      const content = response.choices[0]?.message?.content ?? "";
      return c.json({
        ok: true,
        model: resolvedInput.model.trim(),
        replyPreview: content.slice(0, 80),
      });
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    logger.warn("settings", "llm model test failed", {
      error: safeModelTestError(err),
    });
    return c.json({ error: `测试失败：${safeModelTestError(err)}` }, 400);
  }
});

settingsRoute.post("/models", async (c) => {
  const denied = await denySettingsMutation(c);
  if (denied) return denied;
  try {
    const input = parseModelInput(await c.req.json<Record<string, unknown>>());
    const errors = validateLlmModelInput(input);
    if (errors.length > 0) return c.json({ error: errors.join("；") }, 400);
    try {
      await assertSafeModelBaseUrl(input.baseURL);
    } catch (err) {
      if (err instanceof UnsafeBaseUrlError) return c.json({ error: err.message }, 400);
      throw err;
    }
    const model = await createLlmModelConfig(input);
    logger.info("settings", "llm model created", {
      modelId: model.id,
      provider: model.provider,
      model: model.model,
    });
    return c.json({ model: toPublicModelConfig(model) }, 201);
  } catch (err) {
    logger.error("settings", "create llm model failed", { error: String(err) });
    return c.json({ error: "新增模型配置失败" }, 400);
  }
});

settingsRoute.patch("/models/:modelId", async (c) => {
  const denied = await denySettingsMutation(c);
  if (denied) return denied;
  try {
    const input = parsePartialModelInput(await c.req.json<Record<string, unknown>>());
    if (input.baseURL !== undefined) {
      try {
        await assertSafeModelBaseUrl(input.baseURL);
      } catch (err) {
        if (err instanceof UnsafeBaseUrlError) return c.json({ error: err.message }, 400);
        throw err;
      }
    }
    const updated = await updateLlmModelConfig(c.req.param("modelId"), input);
    if (!updated) return c.json({ error: "模型配置不存在或不可编辑" }, 404);
    logger.info("settings", "llm model updated", {
      modelId: updated.id,
      provider: updated.provider,
      model: updated.model,
    });
    return c.json({ model: toPublicModelConfig(updated) });
  } catch (err) {
    logger.error("settings", "update llm model failed", { error: String(err) });
    return c.json({ error: err instanceof Error ? err.message : "保存模型配置失败" }, 400);
  }
});

settingsRoute.post("/models/:modelId/activate", async (c) => {
  const denied = await denySettingsMutation(c);
  if (denied) return denied;
  const activeModel = await setActiveLlmModelConfig(c.req.param("modelId"));
  if (!activeModel) return c.json({ error: "模型配置不存在" }, 404);
  logger.info("settings", "llm model activated", {
    modelId: activeModel.id,
    provider: activeModel.provider,
    model: activeModel.model,
  });
  return c.json({ activeModel: toPublicModelConfig(activeModel) });
});

settingsRoute.delete("/models/:modelId", async (c) => {
  const denied = await denySettingsMutation(c);
  if (denied) return denied;
  const deleted = await deleteLlmModelConfig(c.req.param("modelId"));
  return deleted
    ? c.json({ ok: true })
    : c.json({ error: "模型配置不存在、正在使用或不可删除" }, 400);
});
