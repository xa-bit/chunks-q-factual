"use strict";

/**
 * chunks-q 内置 GA 定义库与分配逻辑（自 md-q/structure.js 迁出的问题侧部分）。
 *
 * factual 专版：所有块使用同一套非数学 GA（factualFlow.gaNames）+ 数学轨道按内容触发，
 * 不做角色差异化分配（research 的角色→GA 表在 chunks-q 项目中）。
 */

/** 非数学轨道（按 chunk 角色固定分配） */
const NON_MATH_GA_DEFS = [
  { name: "fact", track: "non-math", prompt: "Facts & definitions: facts, numbers, units, definitions, and terminology explicitly stated in the text." },
  { name: "gap", track: "non-math", prompt: "Background & gap: research background, prior work, gaps, motivation, objectives, and hypotheses." },
  { name: "method", track: "non-math", prompt: "Methods & procedures: data, experimental design, steps, metrics, and validation." },
  { name: "relation", track: "non-math", prompt: "Results & relations: trends, distributions, variable relationships, comparisons, anomalies, and sensitivity." },
  { name: "synthesize", track: "non-math", prompt: "Synthesis & significance: aims, contributions, conclusions, implications, applications, and future work." },
  { name: "critique", track: "non-math", prompt: "Mechanism & critique: causal mechanisms, explanations, comparison with literature, strengths and weaknesses, and limitations." },
];

/** 数学轨道（全文扫描触发，不绑定章节；相互严格正交） */
const MATH_GA_DEFS = [
  { name: "formula", track: "math", prompt: "Formula structure: what each equation states, symbol definitions, dimensional consistency, applicability, and mathematical properties. Ask what a formula IS, not how it is derived." },
  { name: "derive", track: "math", prompt: "Derivation provenance & theorem selection: which known relation, theorem, parameterization, or earlier result each step relies on, under which assumptions it is substituted, and when that substitution is valid. Ask WHICH existing result is used and why it applies — not how to do the algebra." },
  { name: "limit", track: "math", prompt: "Regime & scaling behavior: in which parameter regime the relation takes its limiting form (e.g., geostrophic limit, low Rossby number), what scaling law emerges, and how constants are determined — a physics judgment about regimes, not a mathematical trick." },
  { name: "assumption", track: "math", prompt: "Formal applicability conditions: the concrete parameter ranges, failure regimes, and validity windows under which a relation or derivation holds or breaks. Ask for the FORMAL conditions, not a generic list of assumptions." },
  { name: "definition", track: "math", prompt: "Mathematical definitions: mathematical definitions, value ranges, and constraints of variables, parameters, and operators. Ask what a mathematical object IS defined to be." },
];

const BUILTIN_GA_DEFS = [...NON_MATH_GA_DEFS, ...MATH_GA_DEFS];
const MATH_GA_NAMES = new Set(MATH_GA_DEFS.map((g) => g.name));

/** 角色（中文说明，日志与浏览用） */
const ROLE_LABELS = {
  overview: "概括性章节（聚合）",
  results: "结果（整体）",
  intro: "引言/背景",
  methods: "方法/数据/模型",
  backmatter: "附属部分（不生成问题；可被引用回溯）",
  captions: "图表题注（不生成问题；可被引用回溯）",
  other: "正文其他章节",
};

/** 角色（英文说明，产物文件用：-q-review.md 等；产物统一纯英文） */
const ROLE_LABELS_EN = {
  overview: "Summary sections (aggregated)",
  results: "Results (whole)",
  intro: "Introduction/Background",
  methods: "Methods/Data/Models",
  backmatter: "Backmatter (skipped, kept as reference target)",
  captions: "Captions (skipped, kept as reference target)",
  other: "Body sections",
};
/** GA 名 → 轨道（chunks.jsonl 行缺 track 时的兜底判断） */
function trackOf(name) {
  return MATH_GA_NAMES.has(String(name || "")) ? "math" : "non-math";
}

// ---------------------------------------------------------------------------
// 数学轨道触发器（全文扫描，触发即启用；不绑定章节）
// ---------------------------------------------------------------------------

/** 公式结构：display 公式计数（独立判定） */
function countDisplayFormulas(text) {
  const s = String(text || "");
  const dollars = (s.match(/\$\$[\s\S]*?\$\$/g) || []).length;
  const envs = (s.match(/\\begin\{(equation|align|gather|eqnarray|multline)\*?\}/g) || []).length;
  const brackets = (s.match(/\\\[[\s\S]*?\\\]/g) || []).length;
  return dollars + envs + brackets;
}

/** 含 ≥2 个符号（字母）的行内公式实例数 */
function countSymbolInlineMath(text) {
  return (String(text || "").match(/\$[^$\n]{3,}\$/g) || []).filter((m) => (m.match(/[A-Za-z]/g) || []).length >= 2).length;
}

/** 数学轨道触发条件（每 GA 独立；命中即启用对应数学 GA） */
const MATH_TRIGGER_RES = {
  derive: /\b(?:deriv\w*|substitut\w+|simplif\w+|rearrang\w+|combining)\b/gi,
  limit: /(→|\b(?:limits?|limiting|asymptotic\w*|tends? to|scal(?:e|es|ed|ing)|in the limit|for large|for small|power laws?)\b)/gi,
  assumption: /\b(?:assum\w*|given that|under the condition|neglect\w*|ignored?\b|approximat\w*|valid for|holds when)\b/gi,
  definition: /(?:defined as|is called|denotes|represents|refers to|where\s+\$?[A-Za-z][A-Za-z0-9_{}^]*\$?\s+is)/gi,
};

/** 公式结构触发：display 公式、结构短语，或 ≥2 个含多符号的行内公式 */
function formulaTriggered(text) {
  const s = String(text || "");
  return (
    countDisplayFormulas(s) >= 1 ||
    /(?:defined as|expressed as|given by)/i.test(s) ||
    countSymbolInlineMath(s) >= 2
  );
}

/** 扫描一个 chunk，返回触发的数学 GA 名列表（顺序同 MATH_GA_DEFS） */
function detectMathGas(content) {
  const text = String(content || "");
  const hit = new Set();
  if (formulaTriggered(text)) hit.add("formula");
  for (const [name, re] of Object.entries(MATH_TRIGGER_RES)) {
    re.lastIndex = 0;
    if (re.test(text)) hit.add(name);
  }
  return MATH_GA_DEFS.map((g) => g.name).filter((n) => hit.has(n));
}

// ---------------------------------------------------------------------------
// 块级双轨 GA 分配
// ---------------------------------------------------------------------------

/**
 * GA 名称解析：settings.gaPairs 为覆盖层（改指令/停用），未列出的名称回退内置定义。
 * 显式 enabled=false 返回 null（该 GA 被停用）。
 */
function resolveGaDef(name, settings) {
  const custom = (settings?.gaPairs || []).find((p) => p && p.name === name);
  if (custom && custom.enabled === false) return null;
  const builtin = BUILTIN_GA_DEFS.find((p) => p.name === name);
  return { name, prompt: (custom && custom.prompt) || (builtin && builtin.prompt) || "", track: builtin ? builtin.track : "non-math" };
}

/** 名称列表 → GA 定义列表（去重、停用剔除、补 track；保持传入顺序，非数学在前由调用方保证） */
function resolveGasList(names, settings) {
  const defs = [];
  const seen = new Set();
  for (const n of names) {
    if (seen.has(n)) continue;
    const def = resolveGaDef(n, settings);
    if (!def) continue;
    seen.add(n);
    defs.push({ name: def.name, prompt: def.prompt, track: MATH_GA_NAMES.has(n) ? "math" : "non-math" });
  }
  return defs;
}

/** factual 流程的默认统一 GA（非数学轨道；可在 settings.pipeline.factualFlow.gaNames 覆盖） */
const FACTUAL_DEFAULT_GAS = ["fact", "relation"];

/**
 * factual 流程的块级 GA 分配：所有块使用同一套非数学 GA（settings.pipeline.factualFlow.gaNames，
 * 缺省 fact+relation），数学轨道仍按内容触发（可经 mathTrack 关闭）——与角色无关。
 */
function assignGasFactual(content, settings, opts = {}) {
  const mathOn = opts.mathTrack !== false;
  let names = (opts.gaNames || settings?.pipeline?.factualFlow?.gaNames || FACTUAL_DEFAULT_GAS).map((n) => String(n).trim()).filter(Boolean);
  names = names.length ? names : FACTUAL_DEFAULT_GAS;
  const mathNames = mathOn ? detectMathGas(content) : [];
  return resolveGasList([...names, ...mathNames], settings);
}

module.exports = {
  NON_MATH_GA_DEFS,
  MATH_GA_DEFS,
  BUILTIN_GA_DEFS,
  MATH_GA_NAMES,
  ROLE_LABELS,
  ROLE_LABELS_EN,
  FACTUAL_DEFAULT_GAS,
  trackOf,
  countDisplayFormulas,
  countSymbolInlineMath,
  MATH_TRIGGER_RES,
  formulaTriggered,
  detectMathGas,
  resolveGaDef,
  resolveGasList,
  assignGasFactual,
};
