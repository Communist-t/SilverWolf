/**
 * modules/model-settings.js — 模型设置模块（Developer Tool 风格重构版）
 * 模型配置 CRUD、测试、激活、模板填充
 */

import { apiFetch, apiDelete } from "../core/api-client.js";
import {
  getState, setModelSettings, setSelectedModelConfigId,
  setSelectedModelSnapshot, setActiveModel,
} from "../core/store.js";
import { emit, EventNames } from "../core/events.js";
import { showToast, showActionError, openActionDialog } from "../ui/dialogs.js";

/**
 * 服务商 → 常用模型 ID 建议（用于“模型名称”datalist）
 * 仅保留当前真实有效的官方模型。
 */
const MODEL_PRESET_GROUPS = {
  DeepSeek: ["deepseek-v4-flash", "deepseek-v4-pro"],
  OpenAI: ["gpt-5.1", "gpt-5-mini"],
  Anthropic: ["claude-sonnet-4-5", "claude-opus-4-8"],
  Google: ["gemini-2.5-pro", "gemini-2.5-flash"],
};

const FORM_INPUT_IDS = [
  "msTypeCombo", "modelConfigProvider", "modelConfigBaseUrl",
  "modelConfigModel", "modelConfigApiKey",
];

// 服务商/模型 → motu 人物图标（圆形头像），用于列表左侧直观区分不同模型
const MOTU_ICON_MAP = [
  { re: /deepseek|yunxi|saas/, img: "mermaid" },
  { re: /minimax/, img: "minimax" },
  { re: /openai|gpt|davinci/, img: "dragon" },
  { re: /anthropic|claude/, img: "red" },
  { re: /gemini|google|bard/, img: "cat" },
  { re: /glm|zhipu|chatglm|bigmodel/, img: "zai" },
  { re: /kimi|moonshot/, img: "k" },
  { re: /baidu|wenxin|ernie|qianfan/, img: "medblue" },
  { re: /qwen|tongyi|dashscope/, img: "ancient" },
  { re: /doubao|bytedance|volcengine|ark|byteplus/, img: "seed" },
  { re: /groq|grok|x\.?ai/, img: "devil" },
];

// ─── 工具函数 ────────────────────────────────────────────

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * 模型 → 专属图标 + 主题色（用于列表左侧，视觉区分不同模型/服务商）。
 * 按 provider / baseURL / model 关键词匹配；未命中回退到默认立方体 + 中性色。
 * @returns {string} 完整的 <span class="ms-item-icon ms-tint-*">…</span>
 */
function modelIconHtml(model) {
  const hay = ((model?.provider || "") + " " + (model?.baseURL || "") + " " + (model?.model || "")).toLowerCase();
  // 优先使用 motu 人物头像图标
  for (const m of MOTU_ICON_MAP) {
    if (m.re.test(hay)) {
      return `<span class="ms-item-icon ms-img"><img src="/assets/motu-icons/${m.img}.png" alt="" loading="lazy"></span>`;
    }
  }
  const rules = [
    { re: /deepseek|yunxi|saas/, icon: "ph-brain", tint: "blue" },
    { re: /minimax/, icon: "ph-lightning", tint: "orange" },
    { re: /openai|gpt|davinci/, icon: "ph-robot", tint: "green" },
    { re: /anthropic|claude/, icon: "ph-hand-fist", tint: "amber" },
    { re: /gemini|google|bard/, icon: "ph-gem", tint: "violet" },
    { re: /ollama/, icon: "ph-cpu", tint: "cyan" },
    { re: /kimi|moonshot/, icon: "ph-moon", tint: "violet" },
    { re: /qwen|tongyi|dashscope/, icon: "ph-sparkle", tint: "red" },
    { re: /glm|zhipu|chatglm/, icon: "ph-atom", tint: "blue" },
    { re: /groq|grok|x-?ai/, icon: "ph-rocket", tint: "orange" },
    { re: /meta|llama/, icon: "ph-paw-print", tint: "green" },
    { re: /mistral/, icon: "ph-wind", tint: "cyan" },
    { re: /azure/, icon: "ph-cloud", tint: "cyan" },
  ];
  for (const r of rules) {
    if (r.re.test(hay)) {
      return `<span class="ms-item-icon ms-tint-${r.tint}"><i class="ph ${r.icon}" aria-hidden="true"></i></span>`;
    }
  }
  return '<span class="ms-item-icon ms-tint-muted"><i class="ph ph-cube" aria-hidden="true"></i></span>';
}

function captureModelFormState() {
  return {
    label: document.getElementById("msTypeCombo")?.value,
    provider: document.getElementById("modelConfigProvider")?.value,
    baseUrl: document.getElementById("modelConfigBaseUrl")?.value,
    model: document.getElementById("modelConfigModel")?.value,
    apiKey: document.getElementById("modelConfigApiKey")?.value,
  };
}

function markModelSnapshot() {
  setSelectedModelSnapshot({ ...captureModelFormState() });
}

function getSelectedModel() {
  const id = getState("selectedModelConfigId");
  if (!id) return null;
  const models = getState("modelSettings")?.models || [];
  return models.find((m) => m.id === id) || null;
}

function isSelectedBuiltIn() {
  return !!getSelectedModel()?.builtIn;
}

function isSelectedActive() {
  return !!getSelectedModel()?.active;
}

export function updateModelEditState() {
  const saveBtn = document.getElementById("saveModelConfig");
  if (!saveBtn) return;

  const selectedId = getState("selectedModelConfigId");
  if (!selectedId) {
    // 新建模型：字段已预填，允许保存（必填项由 required 校验）
    saveBtn.disabled = false;
    return;
  }
  if (isSelectedBuiltIn()) {
    saveBtn.disabled = true;
    return;
  }
  const current = captureModelFormState();
  const baseline = getState("selectedModelSnapshot");
  const isDirty = baseline && (
    current.label !== baseline.label ||
    current.provider !== baseline.provider ||
    current.baseUrl !== baseline.baseUrl ||
    current.model !== baseline.model ||
    current.apiKey !== baseline.apiKey
  );
  saveBtn.disabled = !isDirty;
}

function inferProviderName(provider, baseURL, model) {
  const explicitProvider = String(provider || "").replace(/\s+/g, " ").trim();
  const isGeneric = /^(openai\s*compatible|openai\s*兼容|兼容|openai)$/i.test(explicitProvider);
  const explicitSource = explicitProvider.toLowerCase();

  const providerSource = String(baseURL || "").toLowerCase();
  const modelSource = String(model || "").toLowerCase();

  if (explicitSource.includes("deepseek") || providerSource.includes("deepseek") || modelSource.includes("deepseek")) {
    return "DeepSeek";
  }
  if (modelSource.includes("claude") || providerSource.includes("anthropic")) {
    return "Anthropic";
  }
  if (providerSource.includes("google") || modelSource.includes("gemini")) {
    return "Google";
  }
  if (providerSource.includes("azure") || modelSource.includes("azure")) {
    return "Azure";
  }
  return isGeneric ? "OpenAI 兼容" : (explicitProvider || "未知");
}

/**
 * 根据“服务商”更新“模型名称”datalist 建议；
 * 支持自由输入任意模型名称（datalist 仅为建议）。
 */
function syncModelPresetOptions(value) {
  const providerEl = document.getElementById("modelConfigProvider");
  const provider = (providerEl?.value || "").trim();
  const dl = document.getElementById("msTypeOptions");
  if (!dl) return;

  const models = MODEL_PRESET_GROUPS[provider] || [];
  dl.innerHTML = "";
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m;
    dl.appendChild(opt);
  }

  const combo = document.getElementById("msTypeCombo");
  if (value !== undefined && combo) combo.value = value;
}

function toggleBuiltInLock() {
  const builtIn = isSelectedBuiltIn();
  for (const id of FORM_INPUT_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (builtIn) {
      el.setAttribute("readonly", "readonly");
    } else {
      el.removeAttribute("readonly");
    }
  }
}

function updateDeleteButton() {
  const btn = document.getElementById("deleteCurrentModel");
  if (!btn) return;
  const selectedId = getState("selectedModelConfigId");
  const disabled = !selectedId || isSelectedBuiltIn() || isSelectedActive();
  btn.disabled = disabled;
  btn.title = disabled
    ? (!selectedId ? "请先选择一个模型" : isSelectedBuiltIn() ? "内置模型不可删除" : "正在使用的模型不可删除")
    : "";
}

function updateActivateButton() {
  const btn = document.getElementById("msActivate");
  if (!btn) return;
  // 始终显示"设为使用中"，仅在不可用时置灰，避免用户找不到启用入口
  btn.hidden = false;
  const selectedId = getState("selectedModelConfigId");
  const active = isSelectedActive();
  btn.disabled = !selectedId || active;
  btn.title = !selectedId
    ? "请先在左侧选择一个模型"
    : active
      ? "当前已是使用中的模型"
      : "";
}

function updateConfigTitle(title) {
  const el = document.getElementById("msConfigTitle");
  if (el) el.textContent = title || "-";
}

// 右侧"编辑当前模型"徽标：建立左侧选中模型 ↔ 右侧配置的强关联
function updateEditingBadge(model) {
  const badge = document.getElementById("msEditingBadge");
  if (!badge) return;
  const name = (model && (model.label || model.model)) || "";
  badge.hidden = !name;
  badge.textContent = name ? `编辑：${name}` : "";
}

// ─── 渲染供应商列表 & 模型标签 ────────────────────────────

// 当前选中的供应商（左侧），用于过滤右侧模型标签
let selectedProvider = null;

/** 按服务商（inferProviderName 归一）归组，保持原始顺序 */
function groupModelsByProvider(models) {
  const groups = [];
  const groupOf = new Map();
  for (const model of models) {
    const groupName = inferProviderName(model.provider, model.baseURL, model.model);
    let g = groupOf.get(groupName);
    if (!g) {
      g = { name: groupName, models: [] };
      groupOf.set(groupName, g);
      groups.push(g);
    }
    g.models.push(model);
  }
  return groups;
}

/** 解析当前应高亮的供应商：显式选择 > 选中模型 > 激活模型 > 第一个 */
function resolveSelectedProvider() {
  const models = getState("modelSettings")?.models || [];
  if (selectedProvider && models.some((m) => inferProviderName(m.provider, m.baseURL, m.model) === selectedProvider)) {
    return selectedProvider;
  }
  const selId = getState("selectedModelConfigId");
  const sel = models.find((m) => m.id === selId);
  const active = models.find((m) => m.active);
  const ref = sel || active || models[0];
  return ref ? inferProviderName(ref.provider, ref.baseURL, ref.model) : null;
}

/** 左侧：按供应商去重渲染供应商列表（每项 = 一个服务商） */
function renderProviders() {
  const list = document.getElementById("modelConfigList");
  if (!list) return;
  const models = getState("modelSettings")?.models || [];
  list.innerHTML = "";
  if (models.length === 0) {
    list.innerHTML = '<div class="ms-empty">暂无模型配置，点击「添加模型」添加</div>';
    return;
  }
  const current = resolveSelectedProvider();
  for (const g of groupModelsByProvider(models)) {
    list.appendChild(buildProviderItem(g.name, g.models, current));
  }
}

/** 单个供应商项：图标 + 供应商名 + 模型数量 */
function buildProviderItem(providerName, models, currentProvider) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "ms-item ms-provider-item" + (providerName === currentProvider ? " selected" : "");
  item.innerHTML = modelIconHtml(models[0])
    + '<span class="ms-item-copy">'
    + '<span class="ms-item-name ms-provider-name">' + esc(providerName) + '</span>'
    + '<span class="ms-item-sub">' + models.length + ' 个模型</span>'
    + '</span>'
    + '<span class="ms-badge ms-badge-count">' + models.length + '</span>';
  item.addEventListener("click", () => selectProvider(providerName));
  return item;
}

/** 点击供应商：选中该供应商，右侧展示其模型标签并默认选中一个模型 */
function selectProvider(providerName) {
  selectedProvider = providerName;
  const models = getState("modelSettings")?.models || [];
  const group = groupModelsByProvider(models).find((g) => g.name === providerName) || { models: [] };
  renderModelConfigs();
  const selId = getState("selectedModelConfigId");
  const stillInGroup = selId && group.models.some((m) => m.id === selId);
  if (stillInGroup) return;
  const target = group.models.find((m) => m.active) || group.models[0];
  if (target) selectModelConfig(target);
  else openModelSettingsDialog();
}

/** 右侧顶部：渲染当前供应商下的模型标签（chips） */
function renderModelChips() {
  const bar = document.getElementById("modelChipBar");
  if (!bar) return;
  const provider = resolveSelectedProvider();
  const models = getState("modelSettings")?.models || [];
  const group = groupModelsByProvider(models).find((g) => g.name === provider);
  const list = group?.models || [];
  if (list.length === 0) {
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  bar.hidden = false;
  const selId = getState("selectedModelConfigId");
  bar.innerHTML = list.map((m) => {
    const cls = ["ms-chip"];
    if (m.id === selId) cls.push("selected");
    if (m.active) cls.push("is-active");
    let badge = "";
    if (m.active) badge = '<span class="ms-chip-badge ok">使用中</span>';
    else if (!m.hasApiKey) badge = '<span class="ms-chip-badge warn">无Key</span>';
    return '<button type="button" class="' + cls.join(" ") + '" data-id="' + esc(m.id) + '">'
      + '<span class="ms-chip-name">' + esc(m.model || m.label || "未命名") + '</span>'
      + badge
      + '</button>';
  }).join("");
}

/** 统一的模型列表渲染入口：供应商列表 + 模型标签 */
export function renderModelConfigs() {
  renderProviders();
  renderModelChips();
}

/** 构造单个模型列表项（主行 = 模型 ID，副行 = 自定义名称，右侧状态徽标） */
function buildModelItem(model, selectedId) {
  const item = document.createElement("button");
  item.type = "button";
  item.className = "ms-item"
    + (model.id === selectedId ? " selected" : "")
    + (model.active ? " is-active" : "");

  const badges = [];
  if (model.active) badges.push('<span class="ms-item-badge ms-badge-active">使用中</span>');
  else if (model.builtIn) badges.push('<span class="ms-item-badge ms-badge-builtin">内置</span>');
  if (!model.hasApiKey) badges.push('<span class="ms-item-badge ms-badge-warn">无 Key</span>');

  const builtinMark = model.builtIn
    ? '<i class="ph ph-lock ms-lock" title="内置模型，不可编辑/删除"></i>'
    : "";

  item.innerHTML =
    modelIconHtml(model)
    + '<span class="ms-item-copy">'
    + '<span class="ms-item-name">' + esc(model.model || "未命名") + builtinMark + '</span>'
    + '<span class="ms-item-sub">' + esc(model.label || "未命名") + '</span>'
    + '</span>'
    + badges.join("");

  const itemIconImg = item.querySelector(".ms-item-icon img");
  if (itemIconImg) {
    itemIconImg.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openModelIconPreview(itemIconImg.src, item.querySelector(".ms-item-name")?.textContent || "");
    });
  }
  item.addEventListener("click", () => selectModelConfig(model));
  return item;
}

// ─── 数据加载 ────────────────────────────────────────────

export async function loadModelSettings() {
  try {
    const response = await apiFetch("/settings/models", { cache: "no-store" });
    const data = await response.json();
    const settings = {
      models: data.models || [],
      activeModel: data.activeModel || null,
      templates: data.templates || {},
    };
    setModelSettings(settings);

    const activeOrFirst = settings.models.find((m) => m.active) || settings.models[0] || null;
    setActiveModel(activeOrFirst);
    renderModelConfigs();
    updateActiveModelUI(activeOrFirst);
  } catch (e) {
    showActionError(e);
  }
}

// ─── 弹窗操作 ────────────────────────────────────────────

/** 新增供应商：清空供应商信息与模型字段，从零填写服务商名称/地址/秘钥 + 首个模型 */
export function startNewProvider() {
  selectedProvider = null;
  openModelSettingsDialog(false, false);
}

/**
 * 打开模型设置弹窗。
 * @param skipReset  true 保留当前表单值（用于回填选中模型）；false 进入新建态
 * @param keepProviderFields  true 继承当前选中供应商的服务商/地址/秘钥（添加模型）；false 全部清空（新增供应商）
 */
export async function openModelSettingsDialog(skipReset = false, keepProviderFields = true) {
  const dialog = document.getElementById("modelSettingsDialog");
  if (!dialog) return;

  dialog.hidden = false;

  if (!skipReset) {
    // 新建：重置表单；添加模型时保留当前供应商信息，仅清空模型字段
    setSelectedModelConfigId(null);
    setSelectedModelSnapshot(null);
    const form = document.getElementById("modelConfigForm");
    if (form) form.reset();
    const apiKeyInput = document.getElementById("modelConfigApiKey");
    if (apiKeyInput) { apiKeyInput.value = ""; apiKeyInput.placeholder = "sk-... 必填"; apiKeyInput.type = "password"; }
    const providerInput = document.getElementById("modelConfigProvider");
    const baseUrlInput = document.getElementById("modelConfigBaseUrl");
    if (keepProviderFields) {
      // 添加模型：从当前供应商继承服务商名称 / 地址 / 秘钥
      const ref = currentProviderReference();
      if (ref) {
        if (providerInput) providerInput.value = ref.provider || "";
        if (baseUrlInput) baseUrlInput.value = ref.baseURL || "";
        if (apiKeyInput) apiKeyInput.value = ref.apiKey || "";
        selectedProvider = inferProviderName(ref.provider, ref.baseURL, ref.model);
      }
      updateConfigTitle("新建模型");
    } else {
      // 新增供应商：全部留空，从零填写
      updateConfigTitle("新增供应商");
    }
    updateEditingBadge(null);
  }

  // 保持「模型名称」独立，仅同步 datalist 建议值
  syncModelPresetOptions(document.getElementById("msTypeCombo")?.value || "");
  toggleBuiltInLock();
  updateModelEditState();
  updateDeleteButton();
  updateActivateButton();
  renderModelConfigs();
  bindConfigIconInputs();
  updateConfigIcon();
}

/** 当前供应商的参考模型：选中供应商组内 激活模型 > 第一个 */
function currentProviderReference() {
  const models = getState("modelSettings")?.models || [];
  const provider = resolveSelectedProvider();
  if (!provider) return null;
  const group = groupModelsByProvider(models).find((g) => g.name === provider);
  if (!group || group.models.length === 0) return null;
  return group.models.find((m) => m.active) || group.models[0];
}

export function closeModelSettingsDialog() {
  const dialog = document.getElementById("modelSettingsDialog");
  if (dialog) dialog.hidden = true;
  setSelectedModelConfigId(null);
  setSelectedModelSnapshot(null);
}

export function selectModelConfig(model) {
  if (!model) return;
  selectedProvider = inferProviderName(model.provider, model.baseURL, model.model);
  setSelectedModelConfigId(model.id);
  setSelectedModelSnapshot(captureModelFormState());

  const labelInput = document.getElementById("msTypeCombo");
  const providerInput = document.getElementById("modelConfigProvider");
  const baseUrlInput = document.getElementById("modelConfigBaseUrl");
  const modelInput = document.getElementById("modelConfigModel");
  const apiKeyInput = document.getElementById("modelConfigApiKey");

  if (labelInput) labelInput.value = model.label || "";
  if (providerInput) providerInput.value = model.provider || "";
  if (baseUrlInput) baseUrlInput.value = model.baseURL || "";
  if (modelInput) modelInput.value = model.model || "";
  if (apiKeyInput) {
    // 明文显示已保存的密钥；默认 password 掩码，点眼睛可显示
    apiKeyInput.value = model.apiKey || "";
    apiKeyInput.type = "password";
    apiKeyInput.placeholder = model.apiKey ? "sk-... 明文已回填，修改请直接编辑" : "sk-... 必填";
  }
  updateConfigTitle(model.model || model.label || "未命名");
  updateEditingBadge(model);
  // 仅按服务商同步 datalist 建议；「模型名称」由 labelInput 独立回填，不与模型 ID 联动
  syncModelPresetOptions(model.label || "");
  markModelSnapshot();
  toggleBuiltInLock();
  openModelSettingsDialog(true);
  updateConfigIcon();
}

// ─── 激活/删除模型 ───────────────────────────────────────

export async function activateModelConfig(modelId) {
  try {
    const response = await apiFetch(`/settings/models/${encodeURIComponent(modelId)}/activate`, {
      method: "POST",
    });
    const data = await response.json();
    setActiveModel(data.activeModel || null);
    emit(EventNames.MODEL_ACTIVATE, data.activeModel || null);
    await loadModelSettings();
    showToast("模型已设为使用中");
  } catch (e) {
    showActionError(e);
  }
}

export async function deleteModelConfig(modelId, label) {
  const confirmed = await openActionDialog({
    title: "删除模型",
    message: `确定删除「${label || modelId}」吗？`,
    confirmText: "删除",
    danger: true,
  });

  if (confirmed === true || confirmed === "true") {
    try {
      await apiDelete(`/settings/models/${encodeURIComponent(modelId)}`);
      setSelectedModelConfigId(null);
      await loadModelSettings();
      openModelSettingsDialog();
      showToast("模型已删除");
    } catch (e) {
      showActionError(e);
    }
  }
}

// ─── 保存模型 ────────────────────────────────────────────

export async function saveModelConfig() {
  const payload = modelConfigPayload();
  const modelId = getState("selectedModelConfigId");

  try {
    let response;
    if (modelId) {
      const patch = { ...payload };
      if (!patch.apiKey) delete patch.apiKey; // 留空保持不变
      response = await apiFetch(`/settings/models/${encodeURIComponent(modelId)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    } else {
      response = await apiFetch("/settings/models", {
        method: "POST",
        body: JSON.stringify(payload),
      });
    }

    const data = await response.json().catch(() => ({}));
    await loadModelSettings();
    if (data.model) {
      selectModelConfig(data.model);
    } else {
      openModelSettingsDialog();
    }
    showToast(modelId ? "模型已更新" : "模型已添加");
  } catch (e) {
    showActionError(e);
  }
}

// ─── 测试模型 ────────────────────────────────────────────

export async function testModelConfig() {
  const payload = modelConfigPayload();
  const statusEl = document.getElementById("modelTestStatus");
  const feedbackEl = document.getElementById("modelSettingsFeedback");

  if (statusEl) {
    statusEl.innerHTML = '<i class="ph ph-circle-notch ph-spin" aria-hidden="true"></i><span>测试中...</span>';
    statusEl.className = "ms-status testing";
  }
  if (feedbackEl) feedbackEl.hidden = true;

  try {
    const response = await apiFetch("/settings/models/test", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));

    if (statusEl) {
      statusEl.innerHTML = data.ok
        ? '<i class="ph ph-check-circle" aria-hidden="true"></i><span>Configuration valid</span>'
        : '<i class="ph ph-x-circle" aria-hidden="true"></i><span>连接失败</span>';
      statusEl.className = `ms-status ${data.ok ? "" : "error"}`;
    }
    if (feedbackEl) {
      feedbackEl.hidden = false;
      feedbackEl.textContent = data.ok
        ? `模型可用${data.replyPreview ? `：${data.replyPreview}` : ""}`
        : `错误: ${data.error || "未知错误"}`;
      feedbackEl.className = `ms-feedback ${data.ok ? "success" : "error"}`;
    }
  } catch (e) {
    if (statusEl) {
      statusEl.innerHTML = '<i class="ph ph-x-circle" aria-hidden="true"></i><span>连接失败</span>';
      statusEl.className = "ms-status error";
    }
    if (feedbackEl) {
      feedbackEl.hidden = false;
      feedbackEl.textContent = `错误: ${e.message}`;
      feedbackEl.className = "ms-feedback error";
    }
  }
}

function modelConfigPayload() {
  return {
    label: document.getElementById("msTypeCombo")?.value?.trim() || "",
    provider: document.getElementById("modelConfigProvider")?.value?.trim() || "",
    baseURL: document.getElementById("modelConfigBaseUrl")?.value?.trim() || "",
    model: document.getElementById("modelConfigModel")?.value?.trim() || "",
    apiKey: document.getElementById("modelConfigApiKey")?.value || "",
  };
}

// ─── 激活模型 UI 更新 ────────────────────────────────────

export function updateActiveModelUI(activeModel) {
  const activeModelName = document.getElementById("activeModelName");
  const activeModelProvider = document.getElementById("activeModelProvider");
  const activeModelId = document.getElementById("activeModelId");

  if (activeModelName) activeModelName.textContent = activeModel?.label || activeModel?.model || "未设置";
  if (activeModelProvider) activeModelProvider.textContent = activeModel
    ? inferProviderName(activeModel.provider, activeModel.baseURL, activeModel.model)
    : "-";
  if (activeModelId) activeModelId.textContent = activeModel?.model || "-";
  // 更新侧边栏“模型设置”标签
  const navLabel = document.getElementById("activeModelNavLabel");
  if (navLabel) navLabel.textContent = activeModel?.model || "未设置";
}

// ─── 模块级事件绑定（仅在导入时执行一次） ────────────────

function bindModelSettingsEvents() {
  // 服务商变化 → 更新“模型名称”datalist
  const providerInput = document.getElementById("modelConfigProvider");
  if (providerInput) {
    providerInput.addEventListener("input", () => syncModelPresetOptions());
    providerInput.addEventListener("change", () => syncModelPresetOptions());
  }

  // 模型名称与模型 ID 相互独立，不做自动同步

  // 设为使用中
  const activateBtn = document.getElementById("msActivate");
  if (activateBtn) {
    activateBtn.addEventListener("click", async () => {
      const modelId = getState("selectedModelConfigId");
      if (!modelId) return;
      await activateModelConfig(modelId);
    });
  }

  // MODEL 区 · 添加模型：打开弹窗，在 MODEL 板块下填写「模型名称 + 模型 ID」
  const addModelInSection = document.getElementById("addModelInSection");
  if (addModelInSection) {
    addModelInSection.addEventListener("click", () => openModelSettingsDialog());
  }

  // 右侧顶部“模型标签”（chips）点击：选中模型
  const chipBar = document.getElementById("modelChipBar");
  if (chipBar) {
    chipBar.addEventListener("click", (e) => {
      const chip = e.target.closest(".ms-chip");
      if (!chip) return;
      const id = chip.dataset.id;
      const models = getState("modelSettings")?.models || [];
      const m = models.find((x) => x.id === id);
      if (m) selectModelConfig(m);
    });
  }
}

bindModelSettingsEvents();

// ─── 朗读引擎（VOICE ENGINE） ──────────────────────────────

const TTS_ENGINE_LABELS = { cosyvoice: "阿里云", minimax: "MiniMax", edge: "微软免费" };

/** 拉取引擎列表与当前选择并渲染 */
async function loadVoiceEngine() {
  const wrap = document.getElementById("voiceEngineOptions");
  if (!wrap) return;
  try {
    const response = await apiFetch("/settings/tts", { cache: "no-store" });
    const data = await response.json();
    renderVoiceEngineOptions(data.engines || [], data.engine);
  } catch {
    wrap.innerHTML = '<span class="ms-voice-unavail">引擎状态读取失败</span>';
  }
}

function renderVoiceEngineOptions(engines, currentEngine) {
  const wrap = document.getElementById("voiceEngineOptions");
  if (!wrap) return;
  wrap.innerHTML = engines.map((e) => {
    const active = e.id === currentEngine;
    const unavailable = !e.configured;
    return `
      <button type="button" role="radio" aria-checked="${active}"
        class="ms-voice-item ${active ? "active" : ""} ${unavailable ? "unconfigured" : ""}"
        data-engine="${e.id}">
        <span class="ms-voice-radio" aria-hidden="true"></span>
        <span class="ms-voice-copy">
          <span class="ms-voice-name">${esc(e.label)}${active ? '<em class="ms-voice-tag">使用中</em>' : ""}</span>
          <span class="ms-voice-desc">${unavailable ? "未配置 API Key，选择后朗读会报错" : esc(e.desc)}</span>
        </span>
      </button>`;
  }).join("");
}

async function onVoiceEngineClick(e) {
  const btn = e.target.closest(".ms-voice-item");
  if (!btn || btn.classList.contains("active")) return;
  const engine = btn.dataset.engine;
  try {
    const response = await apiFetch("/settings/tts", {
      method: "PUT",
      body: JSON.stringify({ engine }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      showToast(data.error || "切换朗读引擎失败");
      return;
    }
    renderVoiceEngineOptions(data.engines || [], data.engine);
    showToast(`朗读引擎已切换：${TTS_ENGINE_LABELS[engine] || engine}`);
  } catch (err) {
    showToast(err?.message ? `切换失败：${err.message}` : "切换朗读引擎失败");
  }
}

/** 打开弹窗时刷新引擎状态 */
function hookVoiceEngineLoad() {
  const dialog = document.getElementById("modelSettingsDialog");
  if (!dialog || dialog.dataset.voiceHooked === "1") return;
  dialog.dataset.voiceHooked = "1";
  const observer = new MutationObserver(() => {
    if (!dialog.hidden) loadVoiceEngine();
  });
  observer.observe(dialog, { attributes: true, attributeFilter: ["hidden"] });
  const options = document.getElementById("voiceEngineOptions");
  if (options) options.addEventListener("click", onVoiceEngineClick);
}

hookVoiceEngineLoad();

// ─── 模型图标 · 点击查看大图 ────────────────────────────────
let _iconPreviewEl = null;

function openModelIconPreview(src, title) {
  if (!_iconPreviewEl) {
    _iconPreviewEl = document.createElement("div");
    _iconPreviewEl.className = "model-icon-preview";
    _iconPreviewEl.setAttribute("role", "dialog");
    _iconPreviewEl.innerHTML =
      '<div class="mip-card">'
      + '<button type="button" class="mip-close" aria-label="关闭">&times;</button>'
      + '<img class="mip-img" alt="模型图标预览">'
      + '<div class="mip-title"></div>'
      + '</div>';
    _iconPreviewEl.addEventListener("click", (e) => {
      if (e.target === _iconPreviewEl || e.target.classList.contains("mip-close")) closeModelIconPreview();
    });
    document.body.appendChild(_iconPreviewEl);
  }
  _iconPreviewEl.querySelector(".mip-img").src = src;
  _iconPreviewEl.querySelector(".mip-title").textContent = title || "";
  _iconPreviewEl.hidden = false;
  document.addEventListener("keydown", _iconPreviewKey);
}

function _iconPreviewKey(e) {
  if (e.key === "Escape") closeModelIconPreview();
}

function closeModelIconPreview() {
  if (_iconPreviewEl) {
    _iconPreviewEl.hidden = true;
    document.removeEventListener("keydown", _iconPreviewKey);
  }
}

// ─── 右侧配置 · 当前模型图标展示 ────────────────────────────
let _configIconBound = false;

function currentFormModel() {
  return {
    provider: document.getElementById("modelConfigProvider")?.value || "",
    baseURL: document.getElementById("modelConfigBaseUrl")?.value || "",
    model: document.getElementById("modelConfigModel")?.value || "",
  };
}

function updateConfigIcon() {
  const el = document.getElementById("msConfigIcon");
  if (!el) return;
  const html = modelIconHtml(currentFormModel());
  const m = html.match(/\/assets\/motu-icons\/([a-z]+)\.png/);
  if (m) {
    el.innerHTML = `<span class="ms-config-avatar"><img src="/assets/motu-icons/${m[1]}.png" alt="" loading="lazy"></span>`;
  } else {
    el.innerHTML = `<span class="ms-config-avatar ms-config-vector">${html}</span>`;
  }
}

function bindConfigIconInputs() {
  if (_configIconBound) return;
  _configIconBound = true;
  ["modelConfigProvider", "modelConfigBaseUrl", "modelConfigModel"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input", updateConfigIcon);
  });
}