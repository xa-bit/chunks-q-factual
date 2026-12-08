"use strict";

/**
 * chunks-q 问题视角定义库（GA refactoring：GA = question perspective，不再是独立生成器）。
 *
 * 旧架构（chunk → 多个 GA pair 各自扫描全文生成问题 → 重合度自查）已移除；
 * 新架构（Stage 1 知识提取 → Stage 2 视角规划 → Stage 3 问题生成）由视角规划
 * 动态选择视角，本模块只提供三个统一视角的定义与解析：
 *
 *   descriptive  描述与概念（Descriptive and Conceptual）—— 取代旧 fact
 *   relational   关系与解释（Relational and Explanatory）—— 吸收旧 relation + formula
 *   integrative  整合与综合（Integrative and Synthetic）—— 取代旧 synthesize
 *
 * GA 标签保留在最终问题行（gaPair 字段镜像 primary perspective），用于分类/筛选/分析。
 */

/** 三视角定义（prompt 为视角指令，注入 Stage 2 规划提示词与 Stage 3 生成提示词） */
const PERSPECTIVES = [
  {
    name: "descriptive",
    label: "描述与概念（Descriptive and Conceptual）",
    prompt: `Test what a scientific phenomenon, concept, process, model, or quantity IS and what its defining characteristics are.

Ask about:
- Definitions and conceptual meaning.
- Scientific characteristics and classifications.
- Conceptual descriptions of processes, models, or structures.
- Important empirical facts explicitly established by the supplied text.
- Quantitative facts when their scientific meaning is worth testing.

This perspective may also cover basic mathematical or model interpretation when the primary objective is understanding what a quantity or model represents rather than reasoning about a relationship.

Do not generate questions that merely copy isolated textual details without independent scientific value.`,
  },
  {
    name: "relational",
    label: "关系与解释（Relational and Explanatory）",
    prompt: `Test HOW and WHY scientific quantities, processes, and phenomena are related.

Ask about:
- Relationships, dependencies, and trends explicitly established by the supplied text.
- Mechanisms and cause-and-effect relationships when supported by the supplied text.
- Comparisons and contrasts.
- Predictions based on established relationships.
- Quantitative relationships and formula interpretation: a formula should be tested when its mathematical structure, parameter roles, quantitative implications, assumptions, or applicability provide meaningful scientific knowledge.
- Model assumptions, applicability conditions, and limitations.

Do not generate questions that merely ask what a symbol represents or how many parameters a formula contains.

Strictly distinguish association, correlation, and causation. Every relationship, mechanism, or quantitative claim must be explicitly supported by the supplied text.`,
  },
  {
    name: "integrative",
    label: "整合与综合（Integrative and Synthetic）",
    prompt: `Test scientific understanding that requires COMBINING multiple related knowledge targets.

Ask about:
- Multi-mechanism interpretation of one phenomenon.
- Cross-process synthesis.
- Connections between individual-level and system-level behavior.
- Integration of theoretical principles and empirical findings.
- Integrated explanations of scientific patterns.
- Multi-step scientific reasoning chains.

A synthesis question must integrate at least two distinct knowledge targets, and the integration must be necessary to answer the question — not decorative.

Do not generate questions that merely mention two facts in the same sentence, combine independently answerable items into a list, or wrap a simple relation as synthesis.`,
  },
];

const PERSPECTIVE_NAMES = new Set(PERSPECTIVES.map((p) => p.name));

/** 主视角中文名（日志与浏览用） */
const PERSPECTIVE_LABELS = Object.fromEntries(PERSPECTIVES.map((p) => [p.name, p.label]));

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

/**
 * 视角名称解析：settings.perspectives 为覆盖层（改指令/停用），未列出的名称回退内置定义。
 * 显式 enabled=false 返回 null（该视角被停用，Stage 2 规划不得推荐它）。
 */
function resolvePerspectiveDef(name, settings) {
  const custom = (settings?.perspectives || []).find((p) => p && p.name === name);
  if (custom && custom.enabled === false) return null;
  const builtin = PERSPECTIVES.find((p) => p.name === name);
  if (!builtin) return null;
  return { name, prompt: (custom && custom.prompt) || builtin.prompt, label: builtin.label };
}

/** 全部启用的视角定义（按内置顺序；供 Stage 2 提示词与提示词库使用） */
function enabledPerspectives(settings) {
  return PERSPECTIVES.map((p) => resolvePerspectiveDef(p.name, settings)).filter(Boolean);
}

/** 视角清单块（注入 Stage 2 规划提示词：编号 + 名称 + 指令全文） */
function perspectivesBlock(settings) {
  return enabledPerspectives(settings)
    .map((p, i) => `${i + 1}. "${p.name}" — ${p.label}\n   ${p.prompt}`)
    .join("\n\n");
}

/**
 * 历史 GA 兼容映射（仅用于旧记录的展示/说明，不参与新管线生成，也绝不回写历史数据）：
 * fact→descriptive、relation/formula→relational、synthesize→integrative。
 */
const LEGACY_GA_MAPPING = {
  fact: "descriptive",
  relation: "relational",
  synthesize: "integrative",
  formula: "relational",
};

/**
 * 问题行 track 推导（多轮追问选链沿用旧 math 轨语义）：
 * 问题引用的知识目标中存在 formula_based / quantitative 的定量地位 → math，否则 non-math。
 */
function trackForKnowledgeTargets(pointsById, targetIds) {
  for (const id of targetIds || []) {
    const kp = pointsById.get(id);
    if (kp && (kp.quantitativeStatus === "formula_based" || kp.quantitativeStatus === "quantitative")) return "math";
  }
  return "non-math";
}

/** generationType → perspective/gaPair 兼容别名（下游 q-a 与旧浏览仍读这两个字段） */
const GENERATION_TYPE_ALIASES = {
  individual: "descriptive",
  within_document_group: "relational",
  cross_document_group: "integrative",
};

module.exports = {
  GENERATION_TYPE_ALIASES,
  PERSPECTIVES,
  PERSPECTIVE_NAMES,
  PERSPECTIVE_LABELS,
  ROLE_LABELS,
  ROLE_LABELS_EN,
  LEGACY_GA_MAPPING,
  resolvePerspectiveDef,
  enabledPerspectives,
  perspectivesBlock,
  trackForKnowledgeTargets,
};
