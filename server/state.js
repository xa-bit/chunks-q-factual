"use strict";

// 配置管理：server/state.json 持久化，白名单深合并 + 类型收敛（移植自 md-q）。
// chunks-q 只保留问题侧设置；切分侧设置（切分长度/流程覆盖/前提回溯上限）
// 在上游 md-chunks 项目中，本项目的输入是其 -chunks.jsonl 产物。

const fs = require("fs");
const path = require("path");
const { QUESTION_PROMPT_EN, QUESTION_PROMPT_ZH } = require("./prompts");
const { PERSPECTIVES } = require("./ga");

const STATE_PATH = path.join(__dirname, "state.json");

/**
 * 视角定义覆盖层（GA refactoring：三个统一视角，Stage 2 视角规划动态选择，
 * 不再有逐块分配/触发模式）。settings.perspectives 可改指令/停用，未列出的名称回退内置定义。
 */
const DEFAULT_PERSPECTIVES = PERSPECTIVES.map((p) => ({
  name: p.name,
  prompt: p.prompt,
  enabled: true,
}));

/**
 * 模型供应商注册表（与 md-q/md-chunks 一致）：primary 管三阶段生成 + 重合度复核，
 * judge 管 Q 检查 + 格式自查 + 抽样对比。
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
    knowledgePointLength: 1000, // 每 N 字符提取约 1 个知识点（引导 Stage 1，上限 20/块；最终问题数由 Stage 2 视角规划决定）
    // 前提附录（前提包在 md-chunks 切分侧构建，随 chunks.jsonl 的 premise 字段到达；
    // appendToChunk 决定问题侧是否把前提附加进 chunkContent，q-a 生成答案时上下文自含前提）
    derivationContext: {
      appendToChunk: true,
    },
  },
  models: {
    primary: {
      name: "Qwen3.8-27B（本地，三阶段生成）",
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
    architecture: "complexity", // complexity=十步复杂度架构；legacy=旧三视角实现（仅兼容）
    questionGen: { enabled: true, modelKey: "primary" },
    relationshipAnalysis: {
      enabled: true,
      modelKey: "primary",
      pairBatchSize: 20,
      maxPairCandidates: 100,
      maxNeighborsPerTarget: 6,
      multiBatchSize: 8,
      maxGroupSize: 5,
      maxMultiGroups: 20,
    },
    generation: { individual: true, pairwise: true, multiKnowledge: true, maxConcurrency: 1 },
    factualFlow: {}, // 旧架构遗留键（已废弃，仅占位避免未知键告警）
    questionCheck: { enabled: true, modelKey: "judge", threshold: 4, batchSize: 8 },
    formatCheck: { enabled: true, modelKey: "judge", batchSize: 16 }, // 问题格式自查（LLM）：判问题能否脱离来源文本独立成立（规则式自查恒在，零 LLM）
    // 重合度自查：已退出默认生产流程（Stage 4 先人工审阅）；需要时可在浏览区手动运行，
    // 或显式 enabled=true 回到自动流程。global：全部块合并后再统一跨块查一遍。
    qOverlap: { enabled: false, modelKey: "primary", threshold: 70, global: true, globalBatchSize: 30 },
    sampleCheck: { enabled: true, modelKey: "judge", sampleChunks: 5 }, // 抽样对比检查（厂商模型）
    multiTurn: { enabled: true, nonMath: true, series: true, maxRounds: 1 },
    selfCorrect: { enabled: false }, // 自动自查修正默认关闭；浏览区「自查纠错」按钮可手动独立运行
  },
  perspectives: structuredClone(DEFAULT_PERSPECTIVES),
  prompts: {
    en: QUESTION_PROMPT_EN, // 遗留模板（selfcorrect / sampleCheck 参考问题）；默认生成走三阶段内置提示词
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

/** perspectives 清洗：只保留 {name, prompt, enabled}，无名视角丢弃 */
function sanitizePerspectives(list) {
  if (!Array.isArray(list)) return structuredClone(DEFAULT_PERSPECTIVES);
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim();
    if (!name) continue;
    out.push({ name, prompt: String(item.prompt || "").trim(), enabled: item.enabled !== false });
  }
  return out;
}

/** 兼容别名：旧调用方（测试/工具）仍以 sanitizeGaPairs 引用 */
const sanitizeGaPairs = sanitizePerspectives;

/**
 * 旧版配置迁移：
 * 1) 字符→问题配额（questionGenerationLength）迁移为 字符→知识点配额（knowledgePointLength）；
 * 2) 旧 gaPairs 键被白名单丢弃（旧 11 GA 架构已移除，三个统一视角为内置定义）；
 * 3) 早期遗留提示词/GA 文案迁移。
 */
function migrateLegacyConfig(incoming, s) {
  // 1) 配额迁移：老 state.json 里只有 questionGenerationLength 时把它当作知识点配额沿用
  const t = incoming && typeof incoming === "object" ? incoming.taskConfig : null;
  if (t && typeof t === "object" && t.knowledgePointLength === undefined) {
    const legacy = Number(t.questionGenerationLength);
    if (Number.isFinite(legacy) && legacy > 0) s.taskConfig.knowledgePointLength = Math.max(200, Math.round(legacy));
  }
  // 2) 旧版提示词迁移：早期 state.json 保存了含 evidence 字段的 base 模板。
  //    只迁移"仍是旧默认文案"的项（用角色标题/特征短语识别），用户自定义文案保持不动。
  const legacyRole = /Text Question Generation Expert|文本问题生成专家/;
  for (const lang of Object.keys(s.prompts || {})) {
    const tpl = s.prompts[lang];
    if (typeof tpl !== "string") continue;
    // C 方案：zh-CN 语言选项保留，但统一使用英文提示词。
    if (lang === "zh-CN") {
      s.prompts[lang] = QUESTION_PROMPT_ZH;
      continue;
    }
    if (!legacyRole.test(tpl)) continue;
    if (/evidence/i.test(tpl) || /证据/.test(tpl)) {
      s.prompts[lang] = QUESTION_PROMPT_EN;
    }
  }
  return s;
}

function sanitizeSettings(incoming) {
  const s = mergeInto(structuredClone(DEFAULT_SETTINGS), incoming);
  s.perspectives = sanitizePerspectives(s.perspectives);
  return migrateLegacyConfig(incoming, s);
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
  DEFAULT_PERSPECTIVES,
  MODEL_PROVIDERS,
  sanitizeSettings,
  sanitizePerspectives,
  sanitizeGaPairs, // 兼容别名
  loadState,
  saveState,
};
