"use strict";

/**
 * 统一提示词库（下游问题生成版）：列出运行时实际会发给 LLM 的全部提示词。
 * 本项目只消费上游知识点/知识群，不再有知识提取与关系发现提示词。
 */

const {
  INDIVIDUAL_ASSESSMENT_PROMPT_EN,
  INDIVIDUAL_GENERATION_PROMPT_EN,
  INDIVIDUAL_BASIC_GENERATION_PROMPT_EN,
  WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  FOLLOWUP_PROMPT,
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FORMAT_CHECK_PROMPT,
  QCHECK_PROMPT,
  SAMPLE_COMPARE_PROMPT,
} = require("./prompts");

function placeholders(content) {
  const out = [];
  for (const m of String(content || "").matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function entry({ key, title, description, content, editable = false, stage = "", status = "" }) {
  return { key, title, description, stage, status, editable, content, chars: String(content || "").length, placeholders: placeholders(content) };
}

function listPromptLibrary(settings) {
  const s = settings || {};
  const pipeline = s.pipeline || {};
  const enabled = (k) => (pipeline[k] ? pipeline[k].enabled !== false : true);
  const prompts = [
    entry({
      key: "individual-assessment",
      title: "个体可问性评估（仅当上游缺 individualAssessment 时）",
      description: "判断上游知识点是否适合单独生成问题：eligible / conditional / exclude。本项目优先消费上游已完成的独立价值验证（knowledge 行内 individualAssessment.disposition），只有缺失时才回退到本地评估；评估只控制 Individual 分支，不影响知识群成员资格。{{contextText}} 注入源 chunk 上下文，{{inventory}} 注入知识点清单。",
      content: INDIVIDUAL_ASSESSMENT_PROMPT_EN,
      stage: "个体可问性评估（上游缺评估时的回退）",
      status: "通常不调用（上游已提供评估）",
    }),
    entry({
      key: "individual-generation",
      title: "Individual：单知识点问题生成",
      description: "每个上游知识点一个 plan、一题。{{plans}} 注入计划（plan_id/node_id/disposition），{{inventory}} 注入知识点命题，{{contextText}} 注入源 chunk 上下文，{{question_language}} 注入语言。conditional 计划须先在上下文内解决依赖再成题。",
      content: INDIVIDUAL_GENERATION_PROMPT_EN,
      stage: "Individual 生成（按 chunk 批量）",
      status: enabled("questionGen") && (pipeline.generation?.individual !== false) ? "启用" : "已关闭",
    }),
    entry({
      key: "individual-basic-generation",
      title: "Individual Basic：单知识点基础问生成（百科条目式）",
      description: "每个概念槽一个 plan、一问：What is X? 百科条目式单概念定义问，与进阶批正交互补。{{plans}} 注入基础问计划（plan_id/node_id/concept），{{inventory}} 注入知识点命题，{{contextText}} 注入源 chunk 上下文，{{question_language}} 注入语言。数量由概念槽判定（clamp(槽数,1,3)，零槽兜底命题核心主张）。沿用进阶批全部约束：自含、禁文档导航、禁答案泄漏、保留术语。",
      content: INDIVIDUAL_BASIC_GENERATION_PROMPT_EN,
      stage: "Individual Basic 生成（按 chunk 批量）",
      status: enabled("questionGen") && (pipeline.generation?.individualBasic !== false) ? "启用" : "已关闭",
    }),
    entry({
      key: "within-group-generation",
      title: "Within-document：教材内知识群综合问题生成",
      description: "每个上游知识群（decision=accepted）一个 plan、一题。{{plans}} 注入群计划（含 integrated_understanding 与上游 decision），{{contextText}} 注入按 chunk 组织的教材上下文。要求问题真正需要理解成员间联系；禁止多小问并列；decision=HYPOTHESIS 时按假设表述。",
      content: WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
      stage: "教材内知识群生成（每群一题）",
      status: enabled("questionGen") && (pipeline.generation?.withinGroups !== false) ? "启用" : "已关闭",
    }),
    entry({
      key: "cross-group-generation",
      title: "Cross-document：跨教材知识群综合问题生成",
      description: "每个跨教材知识群一个 plan、一题。{{contextText}} 为按教材分节的多来源上下文（来源边界清晰）。十条规则：真正需要跨教材整合、不逐本复述、不靠术语相似强连、不臆造因果、背景知识不当证据、HYPOTHESIS 按假设表述、独立自含、12–26 词、不携带作者-年份引用、保留冠名术语。",
      content: CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
      stage: "跨教材知识群生成（每群一题）",
      status: enabled("questionGen") && (pipeline.generation?.crossGroups !== false) ? "启用" : "已关闭",
    }),
    entry({
      key: "followup",
      title: "多轮追问",
      description: "对可成链问题生成下一轮追问；{{questions}} 为上一轮问题与上下文。",
      content: FOLLOWUP_PROMPT,
      stage: "多轮追问（multiTurn）",
      status: enabled("multiTurn") ? "启用" : "已关闭",
    }),
    entry({
      key: "overlap",
      title: "重合度自查（可选，默认关闭）",
      description: "块内/跨块问题方向重合判断；{{questions}} 注入问题（含 doc/type 来源字段），{{threshold}} 注入阈值。不能因涉及同一知识点就判重——按回答所需信息比较。",
      content: OVERLAP_PROMPT,
      stage: "重合度自查（可选）",
      status: enabled("qOverlap") ? "启用（非默认）" : "已关闭（默认）",
    }),
    entry({
      key: "overlap-global",
      title: "跨块/跨教材重合度自查（可选）",
      description: "全部问题合并后统一跨块（含跨教材、跨 generationType）查重；{{questions}} 每项带 chunk/doc/type 字段。",
      content: OVERLAP_GLOBAL_PROMPT,
      stage: "重合度自查（跨块，可选）",
      status: enabled("qOverlap") && (pipeline.qOverlap?.global !== false) ? "启用（非默认）" : "已关闭（默认）",
    }),
    entry({
      key: "format",
      title: "格式自查：问题独立性（LLM）",
      description: "judge 判问题能否脱离来源文本独立成立；只读问题文本，不负责重新验证知识关系。",
      content: FORMAT_CHECK_PROMPT,
      stage: "格式自查（LLM）",
      status: enabled("formatCheck") ? "启用" : "已关闭（规则式仍生效）",
    }),
    entry({
      key: "qcheck",
      title: "Q 检查：问题质量打分",
      description: "judge 对问题本身打分并判断是否保留；只依赖问题文本与必要上下文。",
      content: QCHECK_PROMPT,
      stage: "Q 检查",
      status: enabled("questionCheck") ? "启用" : "已关闭",
    }),
    entry({
      key: "sample",
      title: "抽样对比（保留能力，默认关）",
      description: "judge 对抽中块独立生成参考问题再对比；本次下游版未实现参考生成，默认关闭。",
      content: SAMPLE_COMPARE_PROMPT,
      stage: "抽样对比检查",
      status: enabled("sampleCheck") ? "启用" : "已关闭",
    }),
  ];
  return { ok: true, language: s.language === "zh-CN" ? "zh-CN" : "en", prompts };
}

module.exports = { listPromptLibrary };
