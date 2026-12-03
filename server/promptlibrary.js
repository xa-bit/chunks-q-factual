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
  INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
  PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
  MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
  INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
  PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
  MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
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

/**
 * @param {Object} settings 当前服务器设置
 * @returns {{ok:true, language:string, prompts:Array}}
 */
function listPromptLibrary(settings) {
  const s = settings || {};
  const lang = s.language === "zh-CN" ? "zh-CN" : "en";
  const pipeline = s.pipeline || {};
  const enabled = (k) => (pipeline[k] ? pipeline[k].enabled !== false : true);
  const genOn = (k) => (pipeline.generation ? pipeline.generation[k] !== false : true);

  const prompts = [
    entry({
      key: "knowledge-extraction",
      title: "Step 1：科学知识提取",
      description: "每个 chunk 一次调用。{{text}} 注入正文，{{number}} 注入知识点引导配额。输出 chunk_overview、knowledge_inventory（含 source_evidence / key_entities / key_variables / key_processes）与 knowledge_relations（含 relation_type / direction / evidence）。",
      content: KNOWLEDGE_ANALYSIS_PROMPT_EN,
      stage: "Step 1 知识提取",
      status: enabled("questionGen") ? "启用" : "已关闭",
    }),
    entry({
      key: "individual-assessment",
      title: "Step 2：个体问题价值评估",
      description: "对每个知识点独立判断 individual_question_eligible / individual_question_value，以及 relationship_role（core / supporting_only / exclude）；不寻找关系，不生成问题。",
      content: INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
      stage: "Step 2 个体评估",
      status: enabled("relationshipAnalysis") ? "启用" : "已关闭",
    }),
    entry({
      key: "pair-validation",
      title: "Step 4：成对关系验证",
      description: "批量验证 Step 3 保留的候选对（≤知识点数×4）：relation_exists、direction、关系描述、原文 evidence、graph_eligible、pairwise_question_worthy；LLM 通过后再按 value + Step3 客观分排序，最多保留知识点数×2 对进入关系图。",
      content: PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
      stage: "Step 4 关系验证",
      status: enabled("relationshipAnalysis") ? "启用" : "已关闭",
    }),
    entry({
      key: "multi-validation",
      title: "Step 6：多知识整合验证",
      description: "批量验证 Step 5 从关系图发现的多知识组：整合必要性、目标必要性、结构、integrated_understanding、与低阶问题的区分。",
      content: MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
      stage: "Step 6 整合验证",
      status: enabled("relationshipAnalysis") ? "启用" : "已关闭",
    }),
    entry({
      key: "individual-generation",
      title: "Step 7：个体问题生成",
      description: "仅对 Step 2 批准的个体计划生成每计划一题；输出 plan_id + question。",
      content: INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
      stage: "Step 7 个体生成",
      status: genOn("individual") ? "启用" : "已关闭",
    }),
    entry({
      key: "pairwise-generation",
      title: "Step 8：成对关系问题生成",
      description: "仅对 Step 4 批准的成对计划生成每计划一题；测试两个知识目标之间的已验证关系。",
      content: PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
      stage: "Step 8 成对生成",
      status: genOn("pairwise") ? "启用" : "已关闭",
    }),
    entry({
      key: "multi-generation",
      title: "Step 9：多知识整合问题生成",
      description: "仅对 Step 6 批准的多知识计划生成每计划一题；测试至少三个知识目标的整合理解。",
      content: MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
      stage: "Step 9 多知识生成",
      status: genOn("multiKnowledge") ? "启用" : "已关闭",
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

  return { ok: true, language: lang, prompts };
}

module.exports = { listPromptLibrary, placeholders };
