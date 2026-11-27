"use strict";

// 配置管理：server/state.json 持久化，白名单深合并 + 类型收敛（移植自 md-q）。
// chunks-q 只保留问题侧设置；切分侧设置（切分长度/流程覆盖/GA 分配/前提回溯上限）
// 在上游 md-chunks 项目中，本项目的输入是其 -chunks.jsonl 产物。

const fs = require("fs");
const path = require("path");
const { QUESTION_PROMPT_EN, QUESTION_PROMPT_ZH } = require("./prompts");
const { BUILTIN_GA_DEFS, defaultGaEnabled, defaultGaMode, FACTUAL_DEFAULT_GAS } = require("./ga");

const STATE_PATH = path.join(__dirname, "state.json");

/**
 * 默认 GA 定义 = 双轨 11 个内置 GA。GA 分配在本工具完成（读入 chunks.jsonl 后按
 * 角色 + 数学触发）；gaPairs 配置是覆盖层（改指令/停用），未列出的名称回退内置定义，
 * 同时供 AI 对比验证提示词展示。
 */
const DEFAULT_GA_PAIRS = BUILTIN_GA_DEFS.map((p) => ({
  name: p.name,
  prompt: p.prompt,
  enabled: defaultGaEnabled(p.name),
  mode: defaultGaMode(p.name),
}));

/**
 * 模型供应商注册表（与 md-q/md-chunks 一致）：primary 管问题生成 + 重合度自查，
 * judge 管 Q 检查 + 抽样对比。
 */
const MODEL_PROVIDERS = [
  { id: "custom", label: "自定义 / 本地（OpenAI 兼容）", endpoint: "" },
  { id: "local", label: "本地 llama-server", endpoint: "http://127.0.0.1:8080" },
  { id: "deepseek", label: "DeepSeek", endpoint: "https://api.deepseek.com/v1" },
  { id: "openai", label: "OpenAI", endpoint: "https://api.openai.com/v1" },
  { id: "siliconflow", label: "SiliconFlow 硅基流动", endpoint: "https://api.siliconflow.cn/v1" },
  { id: "zhipu", label: "智谱 GLM", endpoint: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "moonshot", label: "Moonshot Kimi", endpoint: "https://api.moonshot.cn/v1" },
  { id: "openrouter", label: "OpenRouter", endpoint: "https://openrouter.ai/api/v1" },
  { id: "modelscope", label: "ModelScope", endpoint: "https://api-inference.modelscope.cn/v1" },
];

const DEFAULT_SETTINGS = {
  language: "en", // 问题语言：'en' | 'zh-CN'
  root: "", // 文件夹模式：文献库根目录（期刊/卷/文献）
  outputDir: "", // 文件模式：-chunks.jsonl 输出目录
  filesInput: "", // 文件模式：-chunks.jsonl 路径（每行一个）
  intervalSec: 3, // 逐文件间隔
  force: false, // 覆盖已存在的 -q.jsonl
  taskConfig: {
    questionGenerationLength: 2000, // 每 N 字符生成 1 个问题
    // 前提附录（前提包在 md-chunks 切分侧构建，随 chunks.jsonl 的 premise 字段到达；
    // appendToChunk 决定问题侧是否把前提附加进 chunkContent，q-a 生成答案时上下文自含前提）
    derivationContext: {
      appendToChunk: true,
    },
  },
  models: {
    primary: {
      name: "Qwen3.8-27B（本地，问题生成）",
      provider: "local",
      endpoint: "http://127.0.0.1:8080/v1",
      apiKey: "",
      modelId: "/mnt/d/model/qwen 3.8 27b/Qwen3.8-27B-Q4_K_M.gguf",
      modelName: "Qwen3.8-27B-local",
      temperature: 0.7,
      maxTokens: 2048,
    },
    judge: {
      name: "DeepSeek Flash（Q 检查/抽样对比）",
      provider: "deepseek",
      endpoint: "https://api.deepseek.com/v1",
      apiKey: "",
      modelId: "deepseek-flash",
      modelName: "deepseek-flash",
      temperature: 0.3,
      maxTokens: 4096,
    },
  },
  pipeline: {
    questionGen: { enabled: true, modelKey: "primary", merged: true },
    // merged=true：每块一次调用覆盖全部 GA（省去逐 GA 重复的全文评估，输出按 ga 分组，
    // 解析失败自动回退逐 GA）；false：每块 × 每 GA 独立调用（质量优先）
    // factual 专版固定策略：所有块使用同一套提示词。
    // factualFlow.gaNames = 统一非数学 GA 集（数学轨道仍按每块内容触发，可整体关闭）
    factualFlow: { gaNames: FACTUAL_DEFAULT_GAS },
    questionCheck: { enabled: true, modelKey: "judge", threshold: 4, batchSize: 8 },
    formatCheck: { enabled: true, modelKey: "judge", batchSize: 16 }, // 问题格式自查（LLM）：判问题能否脱离来源文本独立成立（规则式自查恒在，零 LLM）
    qOverlap: { enabled: true, modelKey: "primary", threshold: 70, global: true, globalBatchSize: 30 }, // 重合度自查（本地模型，%阈值）；global：全部块合并后再统一跨块查一遍
    sampleCheck: { enabled: true, modelKey: "judge", sampleChunks: 5 }, // 抽样对比检查（厂商模型）
    multiTurn: { enabled: true, nonMath: true, series: true, maxRounds: 1 },
    // series：证据相同的多个问题合并为一条追问系列（formula→derive→assumption 深入顺序）；
    // maxRounds：非系列成链问题的追问轮数上限（1=一问一追，2=再对追问追问一次）
  },
  gaPairs: structuredClone(DEFAULT_GA_PAIRS),
  prompts: {
    en: QUESTION_PROMPT_EN,
    "zh-CN": QUESTION_PROMPT_ZH,
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function mergeInto(base, incoming) {
  if (!isPlainObject(incoming)) return base;
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in base)) continue; // 白名单：忽略未知键
    if (isPlainObject(base[k]) && isPlainObject(v)) mergeInto(base[k], v);
    else if (typeof base[k] === typeof v) base[k] = v;
    else if (typeof base[k] === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      base[k] = Number(v); // state.json 手写成字符串时收敛为数字
    }
  }
  return base;
}

/** gaPairs 清洗：只保留 {name, prompt, enabled}，无名角度丢弃 */
function sanitizeGaPairs(list) {
  if (!Array.isArray(list)) return structuredClone(DEFAULT_GA_PAIRS);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim();
    if (!name) continue;
    const mode = item.mode === "trigger" || item.mode === "always" ? item.mode : defaultGaMode(name);
  out.push({ name, prompt: String(item.prompt || "").trim(), enabled: item.enabled !== false, mode });
  }
  return out;
}

function sanitizeSettings(incoming) {
  const s = mergeInto(structuredClone(DEFAULT_SETTINGS), incoming);
  s.gaPairs = sanitizeGaPairs(s.gaPairs);
  return s;
}

function loadState() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    /* 首次运行无 state.json */
  }
  return { settings: sanitizeSettings(saved.settings || saved) };
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

module.exports = {
  STATE_PATH,
  DEFAULT_SETTINGS,
  DEFAULT_GA_PAIRS,
  MODEL_PROVIDERS,
  sanitizeGaPairs,
  sanitizeSettings,
  loadState,
  saveState,
};
