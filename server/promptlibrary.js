"use strict";

/**
 * 统一提示词库：列出项目运行时实际会发给 LLM 的全部顶层提示词。
 * 不含按块实例化后的 payload；只展示模板本身与占位符说明，供网页下拉预览。
 *
 * 活动提示词（知识驱动管线）：
 *   knowledge-analysis / perspective-planning / knowledge-question-gen（Stage 1→2→3）
 *   + followup / format / qcheck / sample（检查与辅助阶段）
 *   + overlap / overlap-global（可选阶段：默认关闭，手动复核可用）
 * 遗留提示词：旧逐 GA 基础模板（QUESTION_PROMPT）不再作为活动生成提示词列出，
 * 仅由自查修正与抽样对比参考问题在后台使用（见 prompts.js deprecated 注释）。
 */
const {
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  PERSPECTIVE_PLANNING_PROMPT_EN,
  KNOWLEDGE_QUESTION_PROMPT_EN,
  FOLLOWUP_PROMPT,
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FORMAT_CHECK_PROMPT,
  QCHECK_PROMPT,
  SAMPLE_COMPARE_PROMPT,
} = require("./prompts");
const { PERSPECTIVES, resolvePerspectiveDef, PERSPECTIVE_LABELS } = require("./ga");

function placeholders(content) {
  const out = [];
  for (const m of String(content || "").matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function entry({ key, title, description, content, editable = false, stage = "", status = "" }) {
  return {
    key,
    title,
    description,
    stage,
    status,
    editable,
    content,
    chars: String(content || "").length,
    placeholders: placeholders(content),
  };
}

/** 当前启用视角的指令统一预览（覆盖层自定义文案生效，未覆盖回退内置定义） */
function buildPerspectivesSummary(settings) {
  const pairs = Array.isArray(settings?.perspectives) && settings.perspectives.length ? settings.perspectives : PERSPECTIVES.map((p) => ({ name: p.name, prompt: p.prompt, enabled: true }));
  const lines = [];
  const enabled = [];
  const disabled = [];
  for (const p of pairs) {
    if (!p || !String(p.name || "").trim()) continue;
    const def = resolvePerspectiveDef(p.name, settings);
    if (!def) {
      disabled.push(p.name);
      continue;
    }
    enabled.push({ name: def.name, label: PERSPECTIVE_LABELS[def.name] || def.name, prompt: String(def.prompt || "").trim() });
  }
  lines.push(`当前启用的问题视角（GA）汇总：启用 ${enabled.length} 个 · 停用 ${disabled.length} 个`);
  lines.push("");
  lines.push("说明：GA 是问题视角，不是独立生成器。Stage 2 视角规划对每个知识目标动态选择适用视角（不逐块分配、不全部触发）；");
  lines.push("视角指令同时注入 Stage 2 规划提示词与 Stage 3 生成提示词；每个问题保留一个主视角（gaPair/perspective 字段）。");
  for (const p of enabled) {
    lines.push("");
    lines.push(`【${p.name}】${p.label}`);
    lines.push(p.prompt || "（指令为空）");
  }
  if (disabled.length) {
    lines.push("");
    lines.push(`已停用（Stage 2 不得推荐）：${disabled.join("、")}`);
  }
  return { content: lines.join("\n"), enabledCount: enabled.length, totalCount: enabled.length + disabled.length };
}

/**
 * @param {Object} settings 当前服务器设置
 * @returns {{ok:true, language:string, prompts:Array}}
 */
function listPromptLibrary(settings) {
  const s = settings || {};
  const lang = s.language === "zh-CN" ? "zh-CN" : "en";
  const pipeline = s.pipeline || {};
  const enabled = (k) => (pipeline[k] ? pipeline[k].enabled !== false : true);

  const prompts = [
    entry({
      key: "knowledge-analysis",
      title: "Stage 1：科学内容分析与知识提取",
      description:
        "每个 chunk 一次调用。{{text}} 注入块正文，{{number}} 注入知识点数量引导配额（每 N 字符约 1 个知识点，可少可多）。输出 chunk_overview + knowledge_inventory（id/proposition/knowledge_type/significance/generalizability/quantitative_status/independent_value）+ knowledge_relations。本阶段只提取知识，不生成问题、不打视角标签。",
      content: KNOWLEDGE_ANALYSIS_PROMPT_EN,
      stage: "Stage 1 科学内容分析（每块）",
      status: enabled("questionGen") ? "启用" : "已关闭",
    }),
    entry({
      key: "perspective-planning",
      title: "Stage 2：问题视角规划",
      description:
        "每个 chunk 一次调用。{{inventory}} 注入 Stage 1 知识清单 JSON，{{perspectivesBlock}} 注入三个视角定义，{{text}} 注入块正文。输出 perspective_plan（knowledge_targets + candidate/recommended_perspectives）与 excluded_knowledge_targets。本阶段只做规划，不生成问题；无效 ID / 无效视角 / 停用视角在代码侧剔除。",
      content: PERSPECTIVE_PLANNING_PROMPT_EN,
      stage: "Stage 2 视角规划（每块）",
      status: enabled("questionGen") ? "启用" : "已关闭",
    }),
    entry({
      key: "knowledge-question-gen",
      title: "Stage 3：知识驱动问题生成",
      description:
        "每个 chunk 一次调用，只执行 Stage 2 推荐的规划项。{{planBlock}} 注入视角规划 JSON，{{inventory}} 注入知识清单，{{text}} 注入块正文，{{contextPreamble}} 注入前提包。输出 [{perspective, knowledge_targets, question}]；代码侧校验视角必须被规划推荐、知识 ID 必须存在。",
      content: KNOWLEDGE_QUESTION_PROMPT_EN,
      stage: "Stage 3 问题生成（每块）",
      status: enabled("questionGen") ? "启用" : "已关闭",
    }),
    entry({
      key: "followup",
      title: "多轮追问",
      description:
        "对可成链问题（数学轨，或证据句实际调用文献引用）生成下一轮追问时使用；{{questions}} 为上一轮问题与上下文。",
      content: FOLLOWUP_PROMPT,
      stage: "多轮追问（multiTurn，Stage 3 后）",
      status: enabled("multiTurn") ? "启用" : "已关闭",
    }),
    entry({
      key: "overlap",
      title: "块内重合度自查（可选）",
      description:
        "可选阶段，默认关闭：生成后先人工审阅，重合度复核可在浏览区手动运行。启用时每块问题生成后判断块内问题方向是否重合。{{questions}} 注入该块问题，{{threshold}} 注入重合阈值；输出 overlap/dupOf/keep/reason。",
      content: OVERLAP_PROMPT,
      stage: "重合度自查（块内，可选）",
      status: enabled("qOverlap") ? "启用（非默认）" : "已关闭（默认）",
    }),
    entry({
      key: "overlap-global",
      title: "跨块重合度自查（可选）",
      description:
        "可选阶段，默认随块内重合度一并关闭；手动复核入口在浏览区。全部块合并后再统一检查一次跨块雷同；{{questions}} 中的每个问题额外带 chunk 字段，{{threshold}} 为阈值。跨块重合才剔除。",
      content: OVERLAP_GLOBAL_PROMPT,
      stage: "重合度自查（跨块，可选）",
      status: enabled("qOverlap") && (pipeline.qOverlap?.global !== false) ? "启用（非默认）" : "已关闭（默认）",
    }),
    entry({
      key: "format",
      title: "格式自查：问题独立性（LLM）",
      description:
        "judge 按“问题能否脱离来源文本独立成立”判定；{{questions}} 注入待查问题，输出 keep/issue/reason。与 Q 检查共用 judge 模型。",
      content: FORMAT_CHECK_PROMPT,
      stage: "格式自查（LLM）",
      status: enabled("formatCheck") ? "启用" : "已关闭（规则式仍生效）",
    }),
    entry({
      key: "qcheck",
      title: "Q 检查：问题质量打分",
      description:
        "judge 对问题本身打分并判断是否保留；{{questions}} 注入问题与 GA 视角，输出 score/keep/reason。低于阈值会被剔除。",
      content: QCHECK_PROMPT,
      stage: "Q 检查",
      status: enabled("questionCheck") ? "启用" : "已关闭",
    }),
    entry({
      key: "sample",
      title: "抽样对比：参考问题 + 评分",
      description:
        "judge 对抽中块独立生成参考问题，再与本地问题逐条对比覆盖度和质量；用于抽样验证，不直接改写问题。参考问题使用遗留通用模板（后台使用，不再作为活动生成提示词列出）。",
      content: SAMPLE_COMPARE_PROMPT,
      stage: "抽样对比检查",
      status: enabled("sampleCheck") ? "启用" : "已关闭",
    }),
  ];

  // 视角汇总预览：当前所有启用视角的定义统一展示（含覆盖层自定义文案）。
  const gaSummary = buildPerspectivesSummary(s);
  prompts.push(
    entry({
      key: "perspectives-summary",
      title: "GA 视角库：当前启用视角定义统一预览",
      description:
        "汇总当前所有启用的 ga pair（问题视角）：逐条列出名称、标签与指令全文；指令为运行时实际生效版本（覆盖层自定义文案生效，未覆盖回退内置定义）。视角由 Stage 2 对每个知识目标动态选择，无逐块分配方式。",
      content: gaSummary.content,
      stage: "GA 视角库",
      status: `启用 ${gaSummary.enabledCount} / 共 ${gaSummary.totalCount} 个`,
    })
  );

  return { ok: true, language: lang, prompts };
}

module.exports = { listPromptLibrary, placeholders };
