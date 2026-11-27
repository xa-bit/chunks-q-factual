"use strict";

/**
 * chunks-q 内置 GA 定义库与分配逻辑（自 md-q/structure.js 迁出的问题侧部分）。
 *
 * factual 专版：所有块使用同一套非数学 GA（factualFlow.gaNames）+ 数学轨道按内容触发，
 * 不做角色差异化分配（research 的角色→GA 表在 chunks-q 项目中）。
 */

/** 非数学轨道（按 chunk 角色固定分配） */
const NON_MATH_GA_DEFS = [
  { name: "fact", track: "non-math", prompt: "Definition: Facts and definitions explicitly stated in the text — concrete facts, numbers, units, named definitions, and terminology.\n\nAsk about:\n- Specific facts, values, numbers, and units stated in the passage.\n- Definitions of terms and concepts as given in the text.\n- Named entities, classifications, and terminology.\n- Direct statements about what something is or what values it takes." },
  { name: "gap", track: "non-math", prompt: "Background & gap: research background, prior work, gaps, motivation, objectives, and hypotheses." },
  { name: "method", track: "non-math", prompt: "Methods & procedures: data, experimental design, steps, metrics, and validation." },
  { name: "relation", track: "non-math", prompt: "Definition: Relationships, causal mechanisms, and process chains described in the text — how variables relate, why phenomena occur, and how processes unfold.\n\nAsk about:\n- Relationships between variables, quantities, or concepts.\n- Causal mechanisms: why something happens, what drives what.\n- Process chains: the sequence of steps in a phenomenon.\n- Comparisons, trends, distributions, and contrasts described in the text.\n- Explanations of observed patterns given by the author." },
  { name: "synthesize", track: "non-math", prompt: "Definition: Synthesis and significance — the overall conceptual structure, summary, implications, and applications presented in the text.\n\nAsk about:\n- How the concepts in the passage fit together into a coherent system.\n- The overall takeaway or main point of a section.\n- Implications, applications, or significance of the concepts.\n- How a concept connects to broader knowledge or to other concepts in the passage.\n- Summaries that require integrating multiple parts of the text." },
  { name: "critique", track: "non-math", prompt: "Mechanism & critique: causal mechanisms, explanations, comparison with literature, strengths and weaknesses, and limitations." },
];

/** 数学轨道（全文扫描触发，不绑定章节；相互严格正交） */
const MATH_GA_DEFS = [
  { name: "formula", track: "math", prompt: "Definition: Formula structure, underlying assumptions, and applicability conditions — what each equation states, which assumptions it relies on, and in which parameter ranges or regimes it holds or breaks.\n\nAsk about:\n- What each equation states and what each symbol means.\n- Dimensional consistency of the formula.\n- Which assumptions the formula relies on (e.g., Boussinesq approximation, geostrophic balance, steady state, linearization).\n- The formal validity window: parameter ranges, physical regimes, and failure conditions under which the formula holds or breaks down.\n- When the formula reduces to a limiting form or requires correction.\n- Which known relation, theorem, or earlier result the formula is derived from, and why that substitution is valid under the stated assumptions." },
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

/**
 * factual 专版默认 GA 启用/分配表：3 个事实类 GA（fact/relation/synthesize）每块必生成，
 * formula 扫描命中才生成；其余 7 个默认停用（可在设置页 GA 定义库中启用并逐 GA 设置分配方式）。
 */
const FACTUAL_GA_PRESETS = {
  fact:       { enabled: true,  mode: "always" },
  relation:   { enabled: true,  mode: "always" },
  synthesize: { enabled: true,  mode: "always" },
  formula:    { enabled: true,  mode: "trigger" },
  derive:     { enabled: false, mode: "trigger" },
  limit:      { enabled: false, mode: "trigger" },
  assumption: { enabled: false, mode: "trigger" },
  definition: { enabled: false, mode: "trigger" },
  gap:        { enabled: false, mode: "always" },
  method:     { enabled: false, mode: "always" },
  critique:   { enabled: false, mode: "always" },
};

/** GA 默认分配方式：数学轨 trigger（扫描命中才生成），其余 always（每块必生成） */
function defaultGaMode(name) {
  return FACTUAL_GA_PRESETS[name]?.mode || (MATH_GA_NAMES.has(String(name)) ? "trigger" : "always");
}

/** GA 默认是否启用 */
function defaultGaEnabled(name) {
  return FACTUAL_GA_PRESETS[name]?.enabled !== false;
}

/** factual 专版默认"每块必生成"的 GA（fact/relation/synthesize） */
const FACTUAL_DEFAULT_GAS = ["fact", "relation", "synthesize"];

/** 默认 gaPairs 表（state.js 的 DEFAULT_GA_PRESET_PAIRS 同源）：启用/分配方式按 FACTUAL_GA_PRESETS */
const DEFAULT_GA_PRESET_PAIRS = BUILTIN_GA_DEFS.map((p) => ({
  name: p.name,
  prompt: p.prompt,
  enabled: defaultGaEnabled(p.name),
  mode: defaultGaMode(p.name),
}));

/**
 * factual 流程的块级 GA 分配（逐 GA 分配方式模式）：
 * 遍历启用的 gaPairs——mode=always 的每块必分配；mode=trigger 的仅在内容扫描命中时分配。
 * 数学/非数学不再硬编码区分，统一由每个 GA 的分配方式决定。
 */
function assignGasFactual(content, settings) {
  const text = String(content || "");
  const hits = new Set(detectMathGas(text)); // 供 mode=trigger 的 GA 判定是否命中
  const pairs = (Array.isArray(settings?.gaPairs) && settings.gaPairs.length ? settings.gaPairs : DEFAULT_GA_PRESET_PAIRS)
    .filter((p) => p && String(p.name || "").trim() && p.enabled !== false);
  const out = [];
  const seen = new Set();
  for (const p of pairs) {
    const mode = p.mode === "trigger" || p.mode === "always" ? p.mode : defaultGaMode(p.name);
    if (mode === "trigger" && !hits.has(p.name)) continue;
    const def = resolveGaDef(p.name, settings);
    if (!def || seen.has(def.name)) continue;
    seen.add(def.name);
    out.push(def);
  }
  return out;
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
  defaultGaMode,
  defaultGaEnabled,
  DEFAULT_GA_PRESET_PAIRS,
};
