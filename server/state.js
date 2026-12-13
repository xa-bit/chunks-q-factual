"use strict";

// 配置管理：server/state.json 持久化，白名单深合并 + 类型收敛。
// 本项目为下游问题生成系统：知识点/知识群由上游（md-chunks-factual、chunks-knowledge）提供，
// 本项目不再有知识提取配额、GA 定义库、关系发现等设置。

const fs = require("fs");
const path = require("path");

const STATE_PATH = path.join(__dirname, "state.json");

/**
 * 模型供应商注册表（与 md-q/md-chunks 家族一致）：primary 管问题生成，
 * judge 管 Q 检查 / LLM 格式自查 / 抽样对比。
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
  language: "en", // 问题语言：'en' | 'zh-CN'（提示词统一英文模板，语言作为 {{question_language}} 注入）
  root: "", // 文件夹模式根目录
  outputDir: "", // 输出目录
  intervalSec: 3, // 逐任务间隔
  force: false, // 覆盖已有产物与计划缓存
  taskConfig: {
    runName: "", // run 名称（Mode B 建议显式命名；Mode A 默认 = chunks 文件 stem）
    context: {
      // 上下文构建预算（字符口径；超限透明截断并记录，装不下 → context_overflow 不生成）
      perChunkMaxChars: 30000,
      maxContextChars: 150000,
      maxChunksPerGroup: 12,
      includePremise: true,
      includeFullEvidence: true,
    },
    questionsPerGroup: 1, // 每个知识群生成问题数（默认 1；不为凑数重复生成近似问题）
    basicDedup: {
      enabled: true, // 基础问两级 LLM 去重（保守：只剔除同概念同答案的重复，保留概念多样性）
      modelKey: "primary",
      withinChunk: true, // Level A：块内去重
      wholeBook: true, // Level B：整本（本次运行范围）去重
      batchSize: 40,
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
      maxTokens: 8192,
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
    questionGen: { enabled: true, modelKey: "primary" },
    generation: { individual: true, withinGroups: true, crossGroups: true, maxConcurrency: 1 },
    questionCheck: { enabled: false, modelKey: "judge", batchSize: 8 }, // 二元质量判定（keep/reason），无分数阈值
    formatCheck: { enabled: false, modelKey: "judge", batchSize: 16 }, // LLM 轮默认关（规则式格式自查恒在，零 LLM）
    qOverlap: { enabled: false, modelKey: "primary", threshold: 70, global: true, globalBatchSize: 30 },
    sampleCheck: { enabled: false, modelKey: "judge", sampleChunks: 5 },
    multiTurn: { enabled: false, nonMath: true, series: true, maxRounds: 1 },
    selfCorrect: { enabled: false },
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function mergeInto(base, incoming) {
  if (!isPlainObject(incoming)) return base;
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in base)) continue; // 白名单：忽略未知键（旧架构设置键随重构自动废弃）
    if (isPlainObject(base[k]) && isPlainObject(v)) mergeInto(base[k], v);
    else if (typeof base[k] === typeof v) base[k] = v;
    else if (typeof base[k] === "number" && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
      base[k] = Number(v);
    }
  }
  return base;
}

function sanitizeSettings(incoming) {
  const s = mergeInto(structuredClone(DEFAULT_SETTINGS), incoming);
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
  MODEL_PROVIDERS,
  sanitizeSettings,
  loadState,
  saveState,
};
