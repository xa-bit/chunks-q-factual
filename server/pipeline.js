"use strict";

/**
 * chunks-q 流水线（知识驱动 v2）：上游 md-chunks 的 <stem>-chunks.jsonl
 *   → Stage 1 科学内容分析与知识提取（字符→知识点配额，产出 Scientific Knowledge Inventory）
 *   → Stage 2 问题视角规划（三视角动态选择，产出 Perspective Plan）
 *   → Stage 3 知识驱动问题生成（只执行被推荐的视角，产出 Candidate Question Pool）
 *   → Stage 4 人工审阅（默认不自动跑重合度检查；问题落盘后进入 awaiting_manual_review）
 *
 * 输入契约（md-chunks 产物）：
 *   <stem>-chunks.jsonl  每行 {index, summary, charLen, content, role, skipGen, premise, premiseRefs}
 *                        （旧产物自带的 gas 字段仅保留透传，不再参与生成）；同目录
 *                        <stem>-chunks-meta.json（可选，提供 docProfile/refCount）、
 *                        <stem>-refs.json（可选，转发为 -q-refs.json）
 *
 * 可选检查阶段（设置可开关/调参）：
 *   formatCheck     格式自查（规则式恒在 + judge LLM 轮）
 *   questionCheck   Q 检查（judge 打分，低于阈值剔除）
 *   qOverlap        重合度自查（默认关闭；可手动在浏览区运行，不参与默认生产流程）
 *   sampleCheck     抽样对比检查（judge 参考问题对比，只记录不剔除）
 *   multiTurn       多轮追问（数学轨/引用问题成链）
 *
 * 产物（<outDir>/ = <stem>-q/，与原 md-q 的 q-a 输入契约一致）：
 *   <stem>-q.jsonl              保留的问题（q-a 的输入契约）：{id, question, label, gaPair(=主视角),
 *                               perspective, knowledgeTargets, manualReview, track, turn/...,
 *                               chunkIndex, chunkName, chunkContent, evidence, 检查字段, excluded...}
 *   <stem>-q-all.jsonl          全部问题（含被剔除的，excluded=true + excludedBy 原因，供浏览标红）
 *   <stem>-q-knowledge.jsonl    Stage 1 知识清单（逐块：chunk_overview + knowledge_inventory + relations）
 *   <stem>-q-plan.jsonl         Stage 2 视角规划（逐块：perspective_plan + excluded_knowledge_targets）
 *   <stem>-q-stats.json         统计表单：总计数、各视角计数、审阅状态、自查/抽样结果汇总、tokens
 *   <stem>-q-refs.json          统一参考文献表快照（自 md-chunks 的 -refs.json 转发）
 *   <stem>-q-meta.json          运行元数据（含 workflow 工作流状态）
 *   <stem>-q-review.md          分块+问题离线浏览文件（剔除问题带 ❌ 标注，含统计表）
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { chatCompletion, newTokenStats, recordUsage, preflightModel } = require("./llm");
const {
  QCHECK_PROMPT,
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FORMAT_CHECK_PROMPT,
  SAMPLE_COMPARE_PROMPT,
  FOLLOWUP_PROMPT,
  QUESTION_PROMPT_EN,
  QUESTION_PROMPT_ZH,
  KNOWLEDGE_ANALYSIS_PROMPT_EN,
  PERSPECTIVE_PLANNING_PROMPT_EN,
  KNOWLEDGE_QUESTION_PROMPT_EN,
  INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
  PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
  MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
  INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
  PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
  MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
  extractJson,
  fillTemplate,
  gaInstructionBlock,
  applyGaInstruction,
  contextPreambleBlock,
} = require("./prompts");
const { autoEvidence, normText, questionChunkContent, seededShuffle, batchesOf } = require("./qutil");
const { ROLE_LABELS, PERSPECTIVES, resolvePerspectiveDef, PERSPECTIVE_LABELS } = require("./ga");
const { knowledgeQuotaFor, preambleFor } = require("./knowledge");
const { runComplexityStagesForChunk, buildPlans } = require("./complexity");
const { chunksStem, outputPaths } = require("./scanner");
const { loadChunksFile, loadQuestionsFile, writeReviewFile } = require("./review");
const { buildAuditData, writeAuditFiles } = require("./audit");
const { collectCorrectionBlocks, correctionMarkdown, summarizeRows } = require("./correction");
const { writeStatusFile } = require("./statusfile");
const { writePipelineReference } = require("./pipelineref");
const { sleep, nowIso, clip } = require("./util");

function md5(s) {
  return crypto.createHash("md5").update(String(s)).digest("hex");
}

/**
 * 遗留问题生成模板（deprecated）：不再用于默认生成管线，仅供自查修正（selfcorrect）
 * 与抽样对比参考问题（sampleCheck）使用。设置项 prompts.en 仍保存该模板。
 */
function questionTemplateFor(settings) {
  const lang = settings.language === "zh-CN" ? "zh-CN" : "en";
  const tpl = settings.prompts && settings.prompts[lang];
  if (!tpl || !tpl.includes("{{text}}") || !tpl.includes("{{number}}")) {
    throw new Error("遗留问题生成提示词缺少 {{text}} / {{number}} 占位符");
  }
  return { lang, tpl };
}

/** 组装遗留提示词（selfcorrect / sampleCheck 参考问题用）：注入视角指令/前提块 */
function buildQuestionPrompt({ tpl, lang, pair, content, want, contextPreamble = "", roleGuide = "" }) {
  const block = pair.fallback ? "" : gaInstructionBlock(pair, lang);
  let effective = tpl;
  if (!effective.includes("{{gaInstruction}}")) effective = applyGaInstruction(effective, block);
  const markers = [];
  if (roleGuide) markers.push(roleGuide.trimEnd());
  if (contextPreamble) markers.push(contextPreamble.trimEnd());
  for (const markerText of markers) {
    const anchor = "## Text to Analyze:";
    if (effective.includes(anchor) && !effective.includes(markerText)) {
      effective = effective.replace(anchor, `${markerText}\n\n${anchor}`);
    }
  }
  return fillTemplate(effective, {
    text: content,
    number: want,
    textLength: content.length,
    gaInstruction: block,
    contextPreamble,
    roleGuide,
  });
}

/** 解析遗留生成输出（selfcorrect / sampleCheck 用；兼容对象与纯字符串两种形态） */
function parseGenItems(parsed) {
  if (!Array.isArray(parsed)) return [];
  const items = [];
  for (let i = 0; i < parsed.length; i++) {
    const it = parsed[i];
    const index = i + 1; // 输出数组位置即编号（模型给的 index 不可靠，统一按位置）
    if (typeof it === "string") {
      const q = it.trim();
      if (q && q.length > 4) items.push({ index, question: q, evidence: null, provided: false });
    } else if (it && typeof it === "object") {
      const q = String(it.question || "").trim();
      if (q && q.length > 4) items.push({ index, question: q, ga: String(it.ga || "").trim(), evidence: String(it.evidence || "").trim(), provided: true });
    }
  }
  return items;
}

/** 选链判定（multiTurn）：数学轨问题，或证据句实际调用了文献引用（span cite）的问题成链 */
function chainEligible(q) {
  if (!q) return false;
  if (q.track === "math") return true;
  return /<span cite=/i.test((q.evidence && q.evidence.quote) || "");
}

/**
 * 把一次 LLM 调用的 usage 均摊到该调用产出的问题上（写入 q.tokens，浏览页按问展示）；
 * prompt/completion/total 分别取整，尾差归最后一个问题；usage 缺失时不标记。
 */
function assignQuestionShares(usage, produced) {
  if (!usage || !Number.isFinite(usage.prompt_tokens) || !produced.length) return;
  const p = Number(usage.prompt_tokens) || 0;
  const c = Number(usage.completion_tokens) || 0;
  const t = Number(usage.total_tokens) || p + c;
  const n = produced.length;
  const rp = Math.floor(p / n);
  const rc = Math.floor(c / n);
  const rt = Math.floor(t / n);
  produced.forEach((q, i) => {
    const last = i === n - 1;
    q.tokens = {
      promptTokens: rp + (last ? p - rp * n : 0),
      completionTokens: rc + (last ? c - rc * n : 0),
      totalTokens: rt + (last ? t - rt * n : 0),
    };
  });
}

/** 合并两个 token 统计（dst 就地累加 src，用于把抽样调用归并到块统计） */
function mergeTokenStats(dst, src) {
  if (!dst || !src) return dst;
  dst.calls += src.calls;
  dst.promptTokens += src.promptTokens;
  dst.completionTokens += src.completionTokens;
  dst.totalTokens += src.totalTokens;
  dst.missingUsage += src.missingUsage;
  return dst;
}

/**
 * 问题格式违规模式（问题格式自查，规则式零 LLM）：命中任一模式即判为引用了来源材料/
 * 元信息，不适合微调/benchmark 语料。英文按词边界，中文直接子串。与提示词
 * Source Grounding 约束同步维护。
 */
const FORMAT_VIOLATION_PATTERNS = [
  { re: /\b(in|from|according to|based on)\s+the\s+(passage|text|textbook|book|chapter|section|paragraph|excerpt|fragment|article|paper|document|source|material)\b/i, label: "in/from the passage·text 等来源指向" },
  { re: /\b(this|that|above|following)\s+(passage|text|textbook|book|chapter|section|paragraph|excerpt|fragment)\b/i, label: "this/the passage·text 等来源指向" },
  { re: /\bthe\s+(passage|text|fragment|excerpt|article)\s+(state|states|describe|describes|mention|mentions|define|defines|explain|explains|say|says|note|notes|claim|claims|argue|argues|discuss|discusses|provide|provides|give|gives|indicate|indicates)\b/i, label: "the passage states 类表述" },
  { re: /\b(the|this|that)\s+passage\s+(characteriz\w*|portray\w*|summariz\w*|outlin\w*|present\w*|describ\w*|discuss\w*|explain\w*|state\w*|show\w*|indicat\w*|suggest\w*)\b/i, label: "the passage characterize/summarize 等文档指代" },
  { re: /\bsynthesiz\w*\s+(the|this|that)\s+passage\b/i, label: "synthesizing the passage" },
  { re: /\b(as|is|are|was|were)\s+(mentioned|stated|noted|provided|given)\b/i, label: "as mentioned/stated/given 类来源表述" },
  { re: /\b(is|are|was|were)\s+(described|discussed|defined|explained|shown)(?!\s+by\b)/i, label: "is described/given 类来源表述（described by … 除外）" },
  { re: /\b(mentioned|described|stated|shown|discussed|defined)\s+(above|in the text|in the passage|earlier|previously)\b/i, label: "described above 类表述" },
  { re: /\b(according to|in)\s+(the\s+)?(author|authors|writer|paper|article|study|book|textbook)\b/i, label: "according to the paper/author 类表述" },
  { re: /\b(figure|fig\.?|table|equation|eq\.?|section|chapter)\s*\d+([\-.]\d+)?\b/i, label: "图表/公式/章节编号引用" },
  { re: /(文中|原文|本段|该段|这段文字|这段文本|如上所述|上述内容|上述文本|如前所述|下述|本书|本教材|教材中|本章|本节|该节|该章|章节中|图\s*\d|表\s*\d)/, label: "文中/本段/本章 等来源指向" },
];

/** 单问格式自查：命中违规模式返回 {ok:false, hits}，否则 {ok:true} */
function formatCheckQuestion(question) {
  const text = String(question || "");
  const hits = FORMAT_VIOLATION_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.label);
  return hits.length ? { ok: false, hits } : { ok: true };
}

/** 批量格式自查：写入 q.formatCheck（后续剔除阶段据此排除，excludedBy="format"） */
function runFormatCheck(questions) {
  for (const q of questions || []) {
    q.formatCheck = formatCheckQuestion(q.question);
  }
}

/**
 * 问题行构造（溯源保证）：每个问题必须携带来源块 index/name/content 与知识驱动元数据
 * （perspective 主视角 + knowledgeTargets 知识目标 ID + manualReview 审阅状态）。
 * gaPair 字段镜像主视角名（下游 q-a/浏览/统计契约沿用）。
 * chunkContent 为空时抛错——宁可失败也不产出无法溯源的问题行。
 */
function toQuestionRow(q, i, stem) {
  const row = {
    id: `${stem}-q${i + 1}`,
    question: q.question,
    label: q.label || "",
    gaPair: q.gaPair || q.perspective || "general",
    perspective: q.perspective || q.gaPair || "general",
    complexityLevel: Number.isInteger(q.complexityLevel) ? q.complexityLevel : null,
    complexityType: q.complexityType || null,
    planId: q.planId || null,
    relationIds: Array.isArray(q.relationIds) ? q.relationIds : [],
    groupId: q.groupId || null,
    knowledgeTargets: Array.isArray(q.knowledgeTargets) ? q.knowledgeTargets : [],
    manualReview: q.manualReview || null, // null=未审阅 | accepted | rejected | edited
    track: q.track === "math" ? "math" : "non-math",
    turn: q.turn === 2 ? 2 : q.turn || 1,
    followTo: q.parentTemp || null,
    followKind: q.followKind || null,
    series: q.seriesId || null,
    seriesTurn: q.seriesTurn || null,
    tempId: q.tempId || null,
    chunkIndex: Number.isInteger(q.chunkIndex) ? q.chunkIndex : null,
    chunkName: q.chunkName || "",
    chunkContent: q.chunkContent || "",
    evidence: q.evidence || null,
    qCheck: q.qCheck || null,
    qOverlap: q.qOverlap || null,
    qOverlapGlobal: q.qOverlapGlobal || null, // 跨块重合度自查结果（可选阶段/手动复核；旧产物无）
    formatCheck: q.formatCheck || null, // 规则式格式自查（命中来源指向表述）
    formatLlm: q.formatLlm || null, // LLM 格式自查（能否脱离来源文本独立成立；旧产物无）
    sampleCheck: q.sampleCheck || null,
    tokens: q.tokens || null, // 生成该问的调用 usage 分摊（浏览页按问展示；旧产物无此字段）
    excluded: q.excluded === true,
    excludedBy: q.excludedBy || null,
  };
  if (!row.chunkContent || !row.chunkName) {
    throw new Error(`问题行缺少来源块信息（chunkName/chunkContent）：${row.id}`);
  }
  return row;
}

// ---------------------------------------------------------------------------
// 分块缓存（断点续跑）：<outDir>/<stem>-q-parts/chunk-<index>-<内容哈希>.jsonl（问题）
//                            <outDir>/<stem>-q-parts/knowledge-<index>-<内容哈希>.json（Stage 1/2）
// 每块的三阶段产物在该块处理完成时即刻落盘；Stage 2 完成即写知识/规划缓存（中断重跑可
// 复用 Stage 1/2 只重跑 Stage 3）；全部合并成功后整目录清理。内容哈希入文件名：
// 上游分块内容变化后旧缓存自然失配（不命中即重新生成）。
// ---------------------------------------------------------------------------

// 缓存版本：架构/字段语义变化时递增，旧缓存文件名自然失配，避免旧三阶段产物被新管线复用。
const PART_CACHE_VERSION = "complexity-v2";

/** 分块缓存文件名（内容哈希前 8 位 + 架构版本；同一块内容/架构变化 → 新文件名 → 缓存失效） */
function partFileName(chunkIndex, content) {
  return `chunk-${chunkIndex}-${md5(String(content || "")).slice(0, 8)}-${PART_CACHE_VERSION}.jsonl`;
}

/** Stage 1/2 知识+规划缓存文件名（与问题缓存同一内容哈希与版本） */
function knowledgeCacheFileName(chunkIndex, content) {
  return `knowledge-${chunkIndex}-${md5(String(content || "")).slice(0, 8)}-${PART_CACHE_VERSION}.json`;
}

/** 写单块问题缓存（空数组也写：标记该块已处理完，重跑时不再生成） */
function writePartRows(file, rows) {
  fs.writeFileSync(file, (rows || []).map((r) => JSON.stringify(r)).join("\n") + ((rows || []).length ? "\n" : ""), "utf8");
}

/**
 * 读单块问题缓存：文件存在且逐行可解析、每行 chunkIndex 与当前块一致 → 返回行数组（可为空数组）；
 * 任何解析失败 / chunkIndex 不一致 → 返回 null（视为无缓存，重新生成并覆盖）。
 */
function loadPartRows(file, chunkIndex) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const rows = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const r = JSON.parse(t);
      if (r.chunkIndex !== chunkIndex) return null;
      rows.push(r);
    } catch {
      return null;
    }
  }
  return rows;
}

/** 写 Stage 1/2 缓存（{inventory, plan} 单 JSON；中断后重跑复用已通过校验的阶段产物） */
function writeKnowledgeCache(file, chunkIndex, data) {
  fs.writeFileSync(file, JSON.stringify({ chunkIndex, inventory: data.inventory, plan: data.plan }), "utf8");
}

/** 读 Stage 1/2 缓存：文件存在、chunkIndex 一致且结构合法 → 返回 {inventory, plan}，否则 null */
function loadKnowledgeCache(file, chunkIndex) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(text);
    if (data.chunkIndex !== chunkIndex) return null;
    if (!data.inventory || !Array.isArray(data.inventory.points) || !data.plan || !Array.isArray(data.plan.planItems)) return null;
    return { inventory: data.inventory, plan: data.plan };
  } catch {
    return null;
  }
}

/** 统计表单构造：总计数 + 各视角计数 + 审阅状态 + 抽样汇总 */
function buildStats({ questions, gaPairNames, sampleSummary, planStats = null }) {
  const byGa = {};
  for (const name of gaPairNames) {
    byGa[name] = { generated: 0, kept: 0, excluded: 0, overlapFlagged: 0, overlapGlobalFlagged: 0, sampled: 0, sampleScoreSum: 0 };
  }
  for (const q of questions || []) {
    const g = (byGa[q.gaPair || "general"] = byGa[q.gaPair || "general"] || {
      generated: 0, kept: 0, excluded: 0, overlapFlagged: 0, overlapGlobalFlagged: 0, sampled: 0, sampleScoreSum: 0,
    });
    g.generated++;
    if (q.excluded) g.excluded++;
    else g.kept++;
    if (q.qOverlap && q.qOverlap.keep === false) g.overlapFlagged++;
    if (q.qOverlapGlobal && q.qOverlapGlobal.keep === false) g.overlapGlobalFlagged++;
    if (q.sampleCheck && Number(q.sampleCheck.score) > 0) {
      g.sampled++;
      g.sampleScoreSum += Number(q.sampleCheck.score);
    }
  }
  for (const g of Object.values(byGa)) {
    g.sampleAvg = g.sampled ? Math.round((g.sampleScoreSum / g.sampled) * 10) / 10 : null;
  }
  const overlapChecked = (questions || []).filter((q) => q.qOverlap).length;
  const overlapFlagged = (questions || []).filter((q) => q.qOverlap && q.qOverlap.keep === false).length;
  const overlapGlobalChecked = (questions || []).filter((q) => q.qOverlapGlobal).length;
  const overlapGlobalFlagged = (questions || []).filter((q) => q.qOverlapGlobal && q.qOverlapGlobal.keep === false).length;
  const byComplexity = {
    level1_individual: { generated: 0, kept: 0, excluded: 0 },
    level2_pairwise: { generated: 0, kept: 0, excluded: 0 },
    level3_multi_knowledge: { generated: 0, kept: 0, excluded: 0 },
  };
  for (const q of questions || []) {
    const key = q.complexityLevel === 2 ? "level2_pairwise" : q.complexityLevel === 3 ? "level3_multi_knowledge" : "level1_individual";
    byComplexity[key].generated++;
    if (q.excluded) byComplexity[key].excluded++;
    else byComplexity[key].kept++;
  }
  const byTrack = { math: { generated: 0, kept: 0, excluded: 0 }, "non-math": { generated: 0, kept: 0, excluded: 0 } };
  const byTurn = {};
  const manualReview = { accepted: 0, rejected: 0, edited: 0, pending: 0 };
  for (const q of questions || []) {
    const t = byTrack[q.track === "math" ? "math" : "non-math"];
    t.generated++;
    if (q.excluded) t.excluded++;
    else t.kept++;
    const tn = String(q.turn === 2 ? 2 : q.turn || 1);
    byTurn[tn] = byTurn[tn] || { generated: 0, kept: 0, excluded: 0 };
    byTurn[tn].generated++;
    if (q.excluded) byTurn[tn].excluded++;
    else byTurn[tn].kept++;
    const mr = q.manualReview || "pending";
    if (manualReview[mr] !== undefined) manualReview[mr]++;
  }
  return {
    generated: (questions || []).length,
    kept: (questions || []).filter((q) => !q.excluded).length,
    excluded: (questions || []).filter((q) => q.excluded).length,
    excludedByQCheck: (questions || []).filter((q) => q.excludedBy === "qCheck").length,
    excludedByOrphan: (questions || []).filter((q) => q.excludedBy === "orphan").length,
    excludedByFormat: (questions || []).filter((q) => q.excludedBy === "format").length,
    excludedByFormatLlm: (questions || []).filter((q) => q.excludedBy === "formatLlm").length,
    excludedByOverlapGlobal: (questions || []).filter((q) => q.excludedBy === "overlapGlobal").length,
    excludedByManual: (questions || []).filter((q) => q.excludedBy === "manual").length,
    seriesCount: new Set((questions || []).filter((q) => q.series).map((q) => q.series)).size,
    excludedByOverlap: (questions || []).filter((q) => q.excludedBy === "overlap").length,
    overlapChecked,
    overlapFlagged,
    overlapGlobalChecked,
    overlapGlobalFlagged,
    manualReview,
    byComplexity,
    relationshipStatistics: planStats || {
      candidatePairs: 0, llmAcceptedPairs: 0, selectedPairs: 0, validatedPairs: 0,
      rejectedPairs: 0, unselectedPairs: 0, approvedPairQuestions: 0,
      candidateIntegrationGroups: 0, approvedIntegrationGroups: 0, rejectedIntegrationGroups: 0,
    },
    byTrack,
    byTurn,
    byGa,
    sampleCheck: sampleSummary || null,
  };
}

/**
 * 读取上游产物：chunks.jsonl（必需）+ chunks-meta.json（可选，docProfile）。
 * @returns {{stem, chunkRows, meta, profile, upstreamLogicTree, upstreamGaLibrary}}
 */
function loadChunksInput(chunksPath, log) {
  const stem = chunksStem(chunksPath);
  const chunkRows = loadChunksFile(chunksPath);
  if (!chunkRows || !chunkRows.length) {
    throw new Error(`无法读取分块文件（需先运行 md-chunks）：${chunksPath}`);
  }
  chunkRows.forEach((c, i) => {
    if (!Number.isInteger(c.index)) c.index = i + 1;
    if (!Array.isArray(c.gas)) c.gas = []; // 旧上游字段：仅透传保留，不再参与生成
    if (!Array.isArray(c.premiseRefs)) c.premiseRefs = [];
  });
  let meta = null;
  const metaPath = path.join(path.dirname(chunksPath), stem + "-chunks-meta.json");
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    log(`未找到上游元数据 ${path.basename(metaPath)}（docProfile 用默认值）`);
  }
  const profile = (meta && meta.docProfile) || { docType: "research", docLabel: "", flow: "research", source: "default (upstream chunks-meta.json missing, treated as research)" };
  return { stem, chunkRows, meta, profile, upstreamLogicTree: (meta && meta.logicTree) || null, upstreamGaLibrary: (meta && meta.gaLibrary) || null };
}

/**
 * 处理单篇文献（问题侧，知识驱动管线）。
 * @param {Object} p
 * @param {string} p.chunksPath 上游 md-chunks 的 <stem>-chunks.jsonl 路径
 * @param {string} p.outDir   输出目录（自动创建，约定 <stem>-q/）
 * @param {Object} p.settings 完整 settings
 * @param {string} [p.stem]   覆盖产物 stem（默认从 chunks 文件名解析）
 * @param {Function} p.log    (line)=>void 进度日志
 * @param {Object} [p.stop]   {stopped:boolean, abort} 停止信号
 * @param {boolean} [p.force] 覆盖模式：true 时忽略分块缓存，全部块重新生成
 */
/** 按前端勾选的 chunk index 过滤；空选择 = 全部（默认）。 */
function selectChunksByIndex(chunkRows, chunkIndexes) {
  const requested = Array.isArray(chunkIndexes)
    ? [...new Set(chunkIndexes.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
    : [];
  if (!requested.length) return { chunks: chunkRows, requested: [], total: chunkRows.length };
  const set = new Set(requested);
  return { chunks: chunkRows.filter((c) => set.has(Number(c.index))), requested, total: chunkRows.length };
}

async function processDocument({ chunksPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false }, force = false, chunkIndexes = null }) {
  const started = Date.now();
  const { stem: parsedStem, chunkRows, meta, profile, upstreamLogicTree, upstreamGaLibrary } = loadChunksInput(chunksPath, log);
  const stem = stemOverride || parsedStem;
  const paths = outputPaths(outDir, stem);
  const stats = { stem, chunks: 0, questions: 0, kept: 0, excluded: 0, partial: false };
  fs.mkdirSync(outDir, { recursive: true });
  try { fs.rmSync(paths.correction, { force: true }); } catch { /* 清理旧自查修正报告失败不影响运行 */ }
  try { fs.rmSync(paths.crossCheck, { force: true }); } catch { /* 清理旧跨块复核报告失败不影响运行 */ }
  const partsDir = path.join(outDir, stem + "-q-parts"); // 分块缓存目录（断点续跑 + 运行中浏览；成功合并后清理）
  fs.mkdirSync(partsDir, { recursive: true });
  try {
    writePipelineReference(paths.pipelineRef, { stem, inputPath: chunksPath, settings });
    log(`三阶段参考文件：${path.basename(paths.pipelineRef)}（流程 + 三阶段提示词 + 三视角）`);
  } catch (e) {
    log(`三阶段参考文件写出失败（不影响问题产物）：${e.message}`);
  }
  const signal = stop && stop.abort ? stop.abort.signal : undefined;
  const tokens = newTokenStats(); // 本文件的 token 消耗统计（按阶段）
  const tokensByChunk = {}; // 按块归属的 token 消耗（三阶段/追问/重合度/抽样；浏览页按块展示）
  const multiTurn = settings.pipeline.multiTurn || {};
  const appendToChunk = settings.taskConfig?.derivationContext?.appendToChunk !== false;
  const ANGLE_CYCLE = { math: ["premise", "whatif", "deepen"], "non-math": ["premise", "deepen", "transfer"] };
  const multiTurnOn = multiTurn.enabled !== false;
  const quotaN = Math.max(200, Number(settings.taskConfig?.knowledgePointLength) || 2000); // 每 N 字符约 1 个知识点

  /** 停止时清理本次运行写出的未完成产物（目录中其他文件不动；分块缓存保留供断点续跑） */
  const cleanPartial = () => {
    const files = [paths.q, paths.qAll, paths.refs, paths.meta, paths.stats, paths.review, paths.audit, paths.auditJson, paths.correction, paths.status, paths.crossCheck, paths.withinCheck, paths.knowledge, paths.plan, paths.pipelineRef];
    let n = 0;
    for (const f of files) {
      try {
        if (fs.existsSync(f)) {
          fs.rmSync(f);
          n++;
        }
      } catch {
        /* 单个文件删除失败不阻塞 */
      }
    }
    log(`已停止：清理本次未完成产物 ${n} 个文件（${outDir} 中其他文件未动）；分块缓存 ${path.basename(partsDir)}/ 保留，重跑可从已完成的块继续`);
    return n;
  };

  const models = settings.models;
  const qModelKey = settings.pipeline.questionGen.modelKey || "primary";
  const qModel = models[qModelKey];
  if (!qModel) throw new Error(`问题生成模型缺失：models.${qModelKey}`);
  const judgeModel = models[settings.pipeline.questionCheck.modelKey] || models.judge;
  const overlapModel = models[settings.pipeline.qOverlap.modelKey] || qModel;
  const sampleModel = models[settings.pipeline.sampleCheck.modelKey] || judgeModel;
  // 审计快照：记录本次运行实际使用的三阶段提示词与实例化元数据（不改变生成逻辑）
  const promptAudit = {
    stages: {
      knowledgeAnalysis: KNOWLEDGE_ANALYSIS_PROMPT_EN,
      individualAssessment: INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN,
      pairValidation: PAIRWISE_RELATION_VALIDATION_PROMPT_EN,
      multiValidation: MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN,
      individualGeneration: INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN,
      pairwiseGeneration: PAIRWISE_QUESTION_GENERATION_PROMPT_EN,
      multiGeneration: MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN,
    },
    instances: [], // {chunkIndex, stage, chars, quota, premiseChars, md5}
    samples: [], // 每阶段的首个完整实例，供审计报告展示
  };
  const recordPromptInstance = ({ chunk, stage, chars, quota, premiseChars = 0, prompt }) => {
    promptAudit.instances.push({
      chunkIndex: chunk.index,
      stage,
      chars,
      quota,
      premiseChars,
      md5: md5(prompt),
    });
    if (!promptAudit.samples.some((s) => s.key === stage)) {
      promptAudit.samples.push({ key: stage, chunkIndex: chunk.index, prompt });
    }
  };

  // 0. 读取上游分块（md-chunks 已完成剥离参考文献 / 切分 / 角色化 / 前提回溯）
  // 前端可选只处理部分 chunks；未选择时默认全部。
  const selection = selectChunksByIndex(chunkRows, chunkIndexes);
  const chunks = selection.chunks;
  if (!chunks.length) throw new Error(`选择的 chunk 在输入文件中不存在或为空：${(chunkIndexes || []).join(", ")}`);
  stats.chunks = chunks.length;
  stats.totalChunks = chunkRows.length;
  const genCount = chunks.filter((c) => !c.skipGen && String(c.content || "").trim()).length;
  log(
    `读取分块 ${path.basename(chunksPath)}：共 ${chunkRows.length} 块` +
      (selection.requested.length ? `；按选择只处理 ${chunks.length} 块（${selection.requested.join(", ")}）` : `；处理全部 ${chunks.length} 块`) +
      `（生成问题 ${genCount} 块，跳过 ${chunks.length - genCount} 块）` +
      `；复杂度驱动管线：每 ${quotaN} 字符约 1 个知识点（引导值）→ 个体评估 + 关系图决定 Level 1/2/3`
  );

  // 1. 模型服务预检：服务未启动/已僵死/显存被 ctx 池占满时，用明确报错拦住队列。
  if (!settings.pipeline.questionGen.enabled) throw new Error("questionGen 阶段被禁用：没有问题来源");
  log(`模型服务预检：${qModel.endpoint}（model=${qModel.modelName || qModel.modelId || "?"} · maxTokens=${qModel.maxTokens ?? "默认"}）…`);
  const probe = await preflightModel(qModel, { signal });
  if (!probe.ok) {
    throw new Error(
      `模型服务预检失败（${probe.detail}）。请检查：① llama-server 是否已启动；` +
        `② --ctx-size 是否过大导致 KV 池占满显存（320K 池需 40GB+，首次计算即可能触发驱动级黑屏，按最大分块调低到 ≤81920）；` +
        `③ 显示输出与 llama-server 同卡时，请为桌面预留显存（或把显示器接核显）。`
    );
  }
  log(`模型服务预检通过（${probe.detail}）`);
  const overlapEnabled = !!(settings.pipeline.qOverlap.enabled && overlapModel && overlapModel.endpoint);
  const overlapThreshold = Math.max(10, Math.min(100, Number(settings.pipeline.qOverlap.threshold) || 70));
  log(
    `Step 流程：1 知识提取 → 2 个体评估 → 3 配对候选 → 4 关系验证 → 5 多知识组发现 → 6 整合验证 → 7/8/9 三分支问题生成 → 10 格式检查 → 人工审阅` +
      `${overlapEnabled ? `；重合度自查已启用（阈值 ${overlapThreshold}%，非默认配置）` : "；重合度自查默认关闭（生成后可直接人工审阅，重合度复核可在浏览区手动运行）"}`
  );
  const items = [];
  const knowledgeRows = []; // Stage 1/2 逐块产物（合并写 -q-knowledge.jsonl / -q-plan.jsonl）
  let resumedChunks = 0; // 命中分块缓存跳过生成的块数
  let freshChunks = 0; // 本次实际调用 LLM 生成的块数

  /** 重合度自查（可选阶段，默认关闭）：对一块的全部问题让本地模型判断方向重合度 */
  const runOverlapCheck = async (chunkQuestions, chunkNo, chunkTok) => {
    if (!overlapEnabled || chunkQuestions.length < 2) return;
    const payload = chunkQuestions.map((q, i) => ({ index: i + 1, question: q.question, ga: q.gaPair || "general", track: q.track === "math" ? "math" : "non-math" }));
    try {
      const out = await chatCompletion(
        overlapModel,
        fillTemplate(OVERLAP_PROMPT, { questions: JSON.stringify(payload, null, 1), threshold: overlapThreshold }),
        {
          timeoutMs: 300000,
          signal,
          tokens,
          stage: `重合度自查(块${chunkNo})`,
          onUsage: (u, fr) => recordUsage(chunkTok, `重合度自查(块${chunkNo})`, u, fr),
        }
      );
      const verdicts = extractJson(out);
      if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
      let flagged = 0;
      chunkQuestions.forEach((q, i) => {
        const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
        if (!v) {
          q.qOverlap = null;
          return;
        }
        const overlap = Math.max(0, Math.min(100, Number(v.overlap) || 0));
        const dupOf = Number.isInteger(v.dupOf) ? v.dupOf : null;
        const keep = v.keep !== false || overlap < overlapThreshold;
        q.qOverlap = { overlap, dupOf, keep, reason: String(v.reason || "").slice(0, 200) };
        if (!keep) flagged++;
      });
      if (flagged) log(`  块 ${chunkNo} 重合度自查：${chunkQuestions.length} 问中 ${flagged} 个方向重合过高`);
    } catch (e) {
      if (stop.stopped) return; // 已停止：不再记录为失败
      log(`  块 ${chunkNo} 重合度自查失败（保留全部问题）：${e.message}`);
    }
  };

  for (let i = 0; i < chunks.length; i++) {
    if (stop.stopped) break;
    const chunk = chunks[i];
    const row = chunkRows.find((r) => r.index === chunk.index) || chunk;
    const body = String(chunk.content || "").trim();
    if (!body) continue;
    const chunkName = chunk.summary || `${stem}-chunk-${chunk.index}`;
    if (chunk.skipGen) {
      log(`  块 ${i + 1} 跳过问题生成（${ROLE_LABELS[chunk.role] || chunk.role}；保留为引用回溯目标）`);
      continue;
    }
    // 分块缓存：force 跳过"读取"旧缓存（该块重新生成），但新结果始终照写（断点续跑 + 运行中浏览）
    const partFile = path.join(partsDir, partFileName(chunk.index, body));
    const knowledgeFile = path.join(partsDir, knowledgeCacheFileName(chunk.index, body));
    if (!force && fs.existsSync(partFile)) {
      const cached = loadPartRows(partFile, chunk.index);
      if (cached) {
        resumedChunks++;
        log(`  块 ${i + 1} 命中分块缓存（${path.basename(partFile)}，${cached.length} 问），跳过三阶段生成`);
        items.push(...cached);
        continue;
      }
    }
    freshChunks++;
    let chunkGenFailed = false; // 本块存在生成调用彻底失败（重试后仍无输出）→ 不写问题缓存，重跑时重试
    const preamble = preambleFor(row.premise, "en");
    const content = questionChunkContent(body, row.premise, appendToChunk);
    if (row.premiseRefs.length) {
      log(`  块 ${i + 1} 前提回溯：${row.premiseRefs.map((r) => `${r.name}(Chunk ${r.chunkIndex})`).join("、")}`);
    }
    const quota = knowledgeQuotaFor(body.length, settings);
    const chunkTok = newTokenStats(); // 本块归属的调用统计（三阶段/追问/重合度），写入 tokensByChunk 供浏览页按块展示

    // ---- Stage 1 知识提取 → Stage 2 视角规划 → Stage 3 问题生成 ----
    let stageResult = null;
    let stageError = "";
    for (let attempt = 1; attempt <= 2 && !stageResult && !stop.stopped; attempt++) {
      try {
        stageResult = await runComplexityStagesForChunk({
          chunk,
          settings,
          model: qModel,
          contextPreamble: preamble,
          tokens,
          onUsage: (u, fr, stage) => recordUsage(chunkTok, `${stage}`, u, fr),
          log,
          stop,
          signal,
        });
      } catch (e) {
        if (stop.stopped) break;
        stageError = e.message;
        if (e.noChunkRetry) {
          log(`  块 ${chunk.index} 复杂度生成失败（已完成降配额重试，不再重复整块）：${e.message}`);
          break;
        }
        if (attempt === 2) log(`  块 ${chunk.index} 复杂度生成失败（重试后仍失败）：${e.message}`);
        else log(`  块 ${chunk.index} 复杂度生成失败，整块重试：${e.message}`);
        await sleep(3000);
      }
    }
    if (stop.stopped) break;
    if (!stageResult) {
      chunkGenFailed = true;
      log(`  块 ${chunk.index} 标记为生成失败（不写入分块缓存，重跑时重试整块）${stageError ? `：${stageError}` : ""}`);
      continue;
    }
    const branchFailures = Object.entries(stageResult.status || {}).filter(([k, v]) => (v === "failed" || v === "partial") && ["individual_generation","pairwise_generation","multi_generation","pair_validation","multi_validation"].includes(k));
    if (branchFailures.length) {
      chunkGenFailed = true;
      log(`  块 ${i + 1} 分支失败/部分结果：${branchFailures.map(([k]) => k).join(", ")}（不写该块完整缓存，重跑可重试失败分支）`);
    }
    const promptStages = [
      ["知识提取", stageResult.prompts.analysis, preamble.length],
      ["个体价值评估", stageResult.prompts.assessment, 0],
      ["成对关系验证", stageResult.prompts.pairValidation, 0],
      ["多知识整合验证", stageResult.prompts.multiValidation, 0],
      ["个体问题生成", stageResult.prompts.individualGeneration, preamble.length],
      ["成对问题生成", stageResult.prompts.pairwiseGeneration, preamble.length],
      ["多知识问题生成", stageResult.prompts.multiGeneration, preamble.length],
    ];
    for (const [stage, prompt, premiseChars] of promptStages) {
      if (prompt) recordPromptInstance({ chunk, stage, chars: body.length, quota, premiseChars, prompt });
    }

    // ---- 候选问题入池（溯源保证 + 证据自动回定位） ----
    const chunkQuestions = [];
    {
      let noEvidence = 0;
      let seq = 0;
      for (const it of stageResult.questions) {
        const ev = autoEvidence(it.question, body);
        if (!ev) noEvidence++;
        seq++;
        chunkQuestions.push({
          question: it.question,
          label: "",
          perspective: it.perspective, // deprecated compatibility alias
          gaPair: it.perspective, // deprecated compatibility alias (q-a/UI legacy)
          complexityLevel: it.complexityLevel,
          complexityType: it.complexityType,
          planId: it.planId,
          relationIds: it.relationIds || [],
          groupId: it.groupId || null,
          knowledgeTargets: it.knowledgeTargets,
          track: it.track || "non-math",
          turn: 1,
          tempId: `t${chunk.index}-${it.planId || it.perspective}-${seq}`,
          parentTemp: null,
          chunkIndex: chunk.index,
          chunkName,
          chunkContent: content,
          evidence: ev ? { id: `e${chunk.index}-${it.planId || it.perspective}-${seq}`, quote: ev, auto: true } : null,
        });
      }
      const genTokens = ["individualGeneration", "pairwiseGeneration", "multiGeneration"].map((k) => stageResult.stageTokens[k]).filter(Boolean);
      const genCalls = genTokens.reduce((n, t) => n + t.calls, 0);
      assignQuestionShares(
        genCalls
          ? {
              prompt_tokens: genTokens.reduce((n, t) => n + t.promptTokens, 0),
              completion_tokens: genTokens.reduce((n, t) => n + t.completionTokens, 0),
              total_tokens: genTokens.reduce((n, t) => n + t.totalTokens, 0),
            }
          : null,
        chunkQuestions
      );
      if (noEvidence) log(`  块 ${i + 1} 问题生成：${noEvidence} 问未能自动回定位证据（保留问题，evidence=null）`);
    }
    // Stage 1/2 归档（合并写知识清单 / 视角规划文件）
    knowledgeRows.push({
      chunkIndex: chunk.index,
      chunkName,
      quota: stageResult.quota,
      overview: stageResult.inventory.overview,
      points: stageResult.inventory.points,
      relations: stageResult.inventory.relations,
      assessment: stageResult.assessment,
      plan: stageResult.plan,
      pairCandidates: stageResult.pairCandidates,
      pairVerdicts: stageResult.pairVerdicts,
      graph: stageResult.graph,
      multiCandidates: stageResult.multiCandidates,
      integrationVerdicts: stageResult.integrationVerdicts,
      planItems: [], // deprecated compatibility field
      excludedTargets: stageResult.assessment.excludedTargets,
      tokens: Object.fromEntries(Object.entries(stageResult.stageTokens).map(([k, v]) => [k, { calls: v.calls, totalTokens: v.totalTokens }])),
    });

    // ---- 系列合并（问1）：证据相同的多个问题合并为一条支持追问的系列链 ----
    let seriesCount = 0;
    if ((multiTurn.series ?? true) && chunkQuestions.length >= 2) {
      const groups = new Map();
      for (const q of chunkQuestions) {
        if (q.turn !== 1 || !q.evidence) continue;
        const key = normText(q.evidence.quote).slice(0, 120);
        if (key.length < 15) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(q);
      }
      const RANK = { 1: 0, 2: 1, 3: 2 };
      for (const members of groups.values()) {
        if (members.length < 2) continue;
        members.sort((a, b) => (RANK[a.complexityLevel] ?? 1) - (RANK[b.complexityLevel] ?? 1));
        const seriesId = `s${chunk.index}-${++seriesCount}`;
        members.forEach((q, j) => {
          q.seriesId = seriesId;
          q.seriesTurn = j + 1;
          q.seriesLen = members.length;
          if (j > 0) {
            q.turn = j + 1;
            q.parentTemp = members[j - 1].tempId;
            q.followKind = "series";
          }
        });
      }
      if (seriesCount) log(`  块 ${i + 1} 系列合并：${seriesCount} 条系列（同证据问题按 Level 1→2→3 顺序串链）`);
    }

    // ---- 多轮追问（multiTurn，选链 + 轮次判定）：仅数学轨问题、或证据句实际调用了
    // 文献引用的问题成链；已成系列的问题不重复追问；追问按轮次循环生成
    if (multiTurnOn) {
      const maxRounds = Math.max(1, Math.min(4, Number(multiTurn.maxRounds) || 1));
      const gaNamesInChunk = [...new Set(chunkQuestions.filter((q) => q.turn === 1 && chainEligible(q) && !q.inSeries).map((q) => q.gaPair))];
      for (const gaName of gaNamesInChunk) {
        let tips = chunkQuestions.filter((q) => q.turn === 1 && q.gaPair === gaName && chainEligible(q) && !q.inSeries);
        if (!tips.length) continue;
        for (let round = 1; round <= maxRounds && tips.length; round++) {
          const firstRound = tips.map((t, j) => {
            const cycle = ANGLE_CYCLE[t.track] || ANGLE_CYCLE.math;
            return { index: j + 1, question: t.question, ga: t.gaPair, track: t.track, angle: cycle[(round - 1) % cycle.length] };
          });
          let fuUsage = null; // 本轮调用的 usage（分摊到本轮产出的追问上）
          try {
            const fuOut = await chatCompletion(
              qModel,
              fillTemplate(FOLLOWUP_PROMPT, { questions: JSON.stringify(firstRound, null, 1) }),
              {
                timeoutMs: 600000,
                signal,
                tokens,
                stage: `追问(${gaName})第${round}轮`,
                maxTokens: Math.max(Number(qModel.maxTokens) || 2048, Math.ceil(tips.length * 140 + 500)),
                onUsage: (u, fr) => {
                  fuUsage = u;
                  recordUsage(chunkTok, `追问(${gaName})第${round}轮`, u, fr);
                },
              }
            );
            const fuParsed = extractJson(fuOut);
            let fuSeq = 0;
            let fuNoParent = 0;
            let fuNoEvidence = 0;
            if (Array.isArray(fuParsed)) {
              const beforeFu = chunkQuestions.length;
              for (const it of parseGenItems(fuParsed)) {
                const meta = firstRound[it.index - 1] || null;
                const parent = meta ? tips[meta.index - 1] : null;
                if (!parent) {
                  fuNoParent++;
                  continue;
                }
                const ev = autoEvidence(it.question, body);
                if (!ev) fuNoEvidence++;
                fuSeq++;
                chunkQuestions.push({
                  question: it.question,
                  label: "",
                  perspective: parent.perspective,
                  gaPair: parent.gaPair,
                  complexityLevel: parent.complexityLevel,
                  complexityType: parent.complexityType,
                  planId: parent.planId,
                  relationIds: parent.relationIds || [],
                  groupId: parent.groupId || null,
                  knowledgeTargets: parent.knowledgeTargets,
                  track: parent.track || "non-math",
                  turn: round + 1,
                  followKind: meta.angle,
                  tempId: `t${chunk.index}-${gaName}-r${round}-f${fuSeq}`,
                  parentTemp: parent.tempId,
                  chunkIndex: chunk.index,
                  chunkName,
                  chunkContent: content,
                  evidence: ev ? { id: `e${chunk.index}-${gaName}-r${round}-f${fuSeq}`, quote: ev, auto: true } : null,
                });
              }
              assignQuestionShares(fuUsage, chunkQuestions.slice(beforeFu));
              log(`  块 ${i + 1} [${gaName}] 第 ${round} 轮追问：+${fuSeq} 条${fuNoParent ? `（无父问题跳过 ${fuNoParent}）` : ""}${fuNoEvidence ? `（${fuNoEvidence} 条未回定位证据）` : ""}`);
            }
          } catch (e) {
            if (!stop.stopped) log(`  块 ${i + 1} [${gaName}] 追问生成失败（保留首轮问题）：${e.message}`);
            break;
          }
          // 下一轮 tips = 本轮新产生的追问
          tips = chunkQuestions.filter((q) => q.turn === round + 1 && q.gaPair === gaName && q.parentTemp && chainEligible(q));
        }
      }
    }

    // 问题格式自查（规则式零 LLM）：命中"in the passage/文中/本章/图2.1"等来源指向即标记，
    // 合并后统一按 excludedBy="format" 剔除（防止污染微调/benchmark 语料）
    runFormatCheck(chunkQuestions);
    const fmtBad = chunkQuestions.filter((q) => q.formatCheck && q.formatCheck.ok === false);
    if (fmtBad.length) log(`  块 ${i + 1} 格式自查：${fmtBad.length} 问命中来源指向表述（${fmtBad[0].formatCheck.hits[0]} 等），将剔除`);
    // 本块重合度自查（可选阶段，默认关闭）
    await runOverlapCheck(chunkQuestions, i + 1, chunkTok);
    if (chunkTok.calls > 0) {
      tokensByChunk[chunk.index] = {
        calls: chunkTok.calls,
        promptTokens: chunkTok.promptTokens,
        completionTokens: chunkTok.completionTokens,
        totalTokens: chunkTok.totalTokens,
        missingUsage: chunkTok.missingUsage,
      };
    }
    // 本块完成即落盘分块缓存（停止时不写：半块结果不得冒充已完成；
    // 本块有生成调用彻底失败时也不写：空/缺角色的缓存会让重跑永久跳过该块）
    if (partFile && !stop.stopped && !chunkGenFailed) {
      writePartRows(partFile, chunkQuestions);
    }
    items.push(...chunkQuestions);
    log(`  块 ${i + 1}/${chunks.length}（${chunk.role}）完成：${body.length} 字符 → 配额 ${quota} 知识点 → ${chunkQuestions.length} 问`);
  }
  if (!force) log(`分块生成汇总：本次新生成 ${freshChunks} 块，复用缓存 ${resumedChunks} 块（${path.basename(partsDir)}/，全部合并成功后自动清理）`);
  const questions = items;
  stats.questions = questions.length;
  if (questions.length === 0) {
    if (stop.stopped) {
      cleanPartial();
      throw new Error("已停止：本次运行已取消，未完成产物已清理");
    }
    throw new Error("未生成任何问题（检查上游 -chunks.jsonl 与模型服务/ knowledgePointLength 设置；生成失败的块见上方日志）");
  }
  log(`共 ${questions.length} 个候选问题进入检查阶段`);

  // 1.5 问题格式自查（LLM 轮次）：规则式自查（1 中已跑）只覆盖已知模式（in the passage 等），
  // 本轮由 judge 按核心原则判定——问题能否脱离来源文本独立成立，兜底未来未知表达。
  const fmtLlmWanted = settings.pipeline.formatCheck?.enabled !== false;
  const fmtLlmModel = judgeModel;
  if (fmtLlmWanted && fmtLlmModel && fmtLlmModel.endpoint) {
    const fmtBatch = Math.max(2, Math.min(200, Number(settings.pipeline.formatCheck?.batchSize) || 16));
    let checked = 0;
    let flagged = 0;
    for (const batch of batchesOf(questions, fmtBatch)) {
      if (stop.stopped) break;
      const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, turn: q.turn === 2 ? 2 : 1 }));
      try {
        const out = await chatCompletion(
          fmtLlmModel,
          fillTemplate(FORMAT_CHECK_PROMPT, { questions: JSON.stringify(payload, null, 1) }),
          { timeoutMs: 180000, signal, tokens, stage: "格式自查(LLM)" }
        );
        const verdicts = extractJson(out);
        if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
        batch.forEach((q, i) => {
          const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
          if (!v) {
            q.formatLlm = null;
            return;
          }
          const keep = v.keep !== false;
          q.formatLlm = {
            keep,
            issue: String(v.issue || "").slice(0, 120),
            reason: String(v.reason || "").slice(0, 200),
          };
          if (!keep) flagged++;
        });
        checked += batch.length;
      } catch (e) {
        if (!stop.stopped) log(`  格式自查(LLM)批次失败（保留全部问题）：${e.message}`);
      }
    }
    log(`格式自查（LLM）：${checked} 问已查，${flagged} 问不能脱离来源文本独立成立（judge: ${fmtLlmModel.modelName}）`);
  } else if (fmtLlmWanted) {
    log("格式自查（LLM）跳过：judge 模型未配置接口地址（规则式格式自查仍生效）");
  }

  // 2. Q 检查（judge 打分；评审失败不误杀）
  if (settings.pipeline.questionCheck.enabled && judgeModel && judgeModel.endpoint) {
    const { threshold, batchSize } = settings.pipeline.questionCheck;
    for (const batch of batchesOf(questions, batchSize)) {
      if (stop.stopped) break;
      const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, ga: q.gaPair || "general" }));
      let verdicts = [];
      try {
        const out = await chatCompletion(
          judgeModel,
          fillTemplate(QCHECK_PROMPT, { questions: JSON.stringify(payload, null, 1) }),
          { timeoutMs: 180000, signal, tokens, stage: "Q检查" }
        );
        verdicts = extractJson(out) || [];
      } catch (e) {
        if (!stop.stopped) log(`  Q检查批次失败（保留全部问题）：${e.message}`);
      }
      batch.forEach((q, i) => {
        const v = Array.isArray(verdicts) ? verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question)) : null;
        const score = Number(v && v.score) || 0;
        const keep = v ? v.keep !== false && score >= threshold : true;
        q.qCheck = { score, keep, reason: (v && v.reason) || "" };
      });
    }
  }

  // 2.4 跨块重合度自查（qOverlap 全局轮次，可选阶段默认关闭；浏览区「只检查」可手动运行）：
  // 全部块生成合并后，对所有问题统一再查一遍跨块方向重合。
  const overlapGlobalOn = overlapEnabled && settings.pipeline.qOverlap.global !== false;
  if (overlapGlobalOn && questions.length >= 2) {
    const gBatchSize = Math.max(2, Math.min(200, Number(settings.pipeline.qOverlap.globalBatchSize) || 30));
    const globalIndex = new Map(questions.map((q, i) => [q, i + 1]));
    let checked = 0;
    let flagged = 0;
    for (const batch of batchesOf(questions, gBatchSize)) {
      if (stop.stopped) break;
      const payload = batch.map((q) => ({ index: globalIndex.get(q), question: q.question, ga: q.gaPair || "general", track: q.track === "math" ? "math" : "non-math", chunk: q.chunkIndex }));
      try {
        const out = await chatCompletion(
          overlapModel,
          fillTemplate(OVERLAP_GLOBAL_PROMPT, { questions: JSON.stringify(payload, null, 1), threshold: overlapThreshold }),
          { timeoutMs: 300000, signal, tokens, stage: "重合度自查(跨块)" }
        );
        const verdicts = extractJson(out);
        if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
        batch.forEach((q) => {
          const idx = globalIndex.get(q);
          const v = verdicts.find((x) => x && (Number(x.index) === idx || x.question === q.question));
          if (!v) {
            q.qOverlapGlobal = null;
            return;
          }
          const overlap = Math.max(0, Math.min(100, Number(v.overlap) || 0));
          const dupNo = Number.isInteger(v.dupOf) ? v.dupOf : null;
          const dupEntry = dupNo != null && dupNo >= 1 && dupNo <= questions.length ? questions[dupNo - 1] : null;
          const crossChunk = dupEntry && batch.includes(dupEntry) && dupEntry !== q && dupEntry.chunkIndex !== q.chunkIndex;
          const keep = !(v.keep === false && crossChunk && overlap >= overlapThreshold) || overlap < overlapThreshold || !dupEntry;
          q.qOverlapGlobal = {
            overlap,
            dupOf: dupEntry ? dupEntry.tempId || dupEntry.id || null : null,
            dupOfChunk: dupEntry ? dupEntry.chunkIndex : null,
            keep,
            reason: String(v.reason || "").slice(0, 200),
          };
          if (!keep && crossChunk) flagged++;
        });
        checked += batch.length;
      } catch (e) {
        if (!stop.stopped) log(`  跨块重合度批次失败（保留全部问题）：${e.message}`);
      }
    }
    log(`跨块重合度自查：${checked} 问已查，${flagged} 个与他块问题方向重合过高（批 ${gBatchSize}）`);
  }

  // 2.5 汇总剔除标记（格式规则 > 格式LLM > 块内重合度 > 跨块重合度 > Q 检查；人工审阅剔除 excludedBy="manual"
  // 在审阅操作时落盘；被剔除的问题保留在 q-all.jsonl 与浏览中标红）
  for (const q of questions) {
    if (q.manualReview === "rejected") {
      q.excluded = true;
      q.excludedBy = "manual";
    } else if (q.formatCheck && q.formatCheck.ok === false) {
      q.excluded = true;
      q.excludedBy = "format";
    } else if (q.formatLlm && q.formatLlm.keep === false) {
      q.excluded = true;
      q.excludedBy = "formatLlm";
    } else if (q.qOverlap && q.qOverlap.keep === false) {
      q.excluded = true;
      q.excludedBy = "overlap";
    } else if (q.qOverlapGlobal && q.qOverlapGlobal.keep === false) {
      q.excluded = true;
      q.excludedBy = "overlapGlobal";
    } else if (q.qCheck && q.qCheck.keep === false) {
      q.excluded = true;
      q.excludedBy = "qCheck";
    }
  }
  // 孤儿追问剔除：父问题被剔除时，其追问失去对话上下文，一并剔除
  const tempMap = new Map(questions.map((q) => [q.tempId, q]));
  let orphanCount = 0;
  for (const q of questions) {
    if (q.parentTemp) {
      const parent = tempMap.get(q.parentTemp);
      if (!parent || parent.excluded) {
        if (!q.excluded) {
          q.excluded = true;
          q.excludedBy = "orphan";
          orphanCount++;
        }
      }
    }
  }
  if (orphanCount) log(`孤儿追问剔除：${orphanCount} 条（父问题未通过检查）`);
  const kept = questions.filter((q) => !q.excluded);
  stats.kept = kept.length;
  stats.excluded = questions.length - kept.length;
  log(`检查汇总：保留 ${kept.length}，剔除 ${questions.length - kept.length}（格式 ${questions.filter((q) => q.excludedBy === "format").length}，格式LLM ${questions.filter((q) => q.excludedBy === "formatLlm").length}，重合度 ${questions.filter((q) => q.excludedBy === "overlap").length}，跨块重合 ${questions.filter((q) => q.excludedBy === "overlapGlobal").length}，Q 检查 ${questions.filter((q) => q.excludedBy === "qCheck").length}）`);
  {
    const byStage = Object.entries(tokens.byStage)
      .map(([k, v]) => `${k}: ${v.promptTokens}+${v.completionTokens}=${v.totalTokens}(${v.calls}次)`)
      .join("；");
    log(
      `tokens 消耗：共 ${tokens.calls} 次 LLM 调用，prompt ${tokens.promptTokens} + completion ${tokens.completionTokens} = ${tokens.totalTokens} tokens` +
        (tokens.missingUsage ? `（${tokens.missingUsage} 次响应未返回 usage，未计入）` : "")
    );
    if (byStage) log(`  分阶段：${byStage}`);
    if (tokens.truncatedCalls) log(`  ⚠ ${tokens.truncatedCalls} 次调用输出被 maxTokens 截断——调高 primary 的 maxTokens（建议 ≥4096）`);
  }

  // 3. 抽样对比检查：judge 模型对抽中块独立生成参考问题，与本地问题对比打分
  let sampleSummary = null;
  const { lang: legacyLang, tpl: legacyTpl } = questionTemplateFor(settings);
  if (settings.pipeline.sampleCheck.enabled && sampleModel && sampleModel.endpoint) {
    const sampleN = Math.max(1, Number(settings.pipeline.sampleCheck.sampleChunks) || 5);
    const keptByChunk = new Map();
    for (const q of kept) {
      if (!keptByChunk.has(q.chunkIndex)) keptByChunk.set(q.chunkIndex, []);
      keptByChunk.get(q.chunkIndex).push(q);
    }
    const chunkIdxs = seededShuffle([...keptByChunk.keys()], stem + ":" + questions.length);
    const sampledIdxs = chunkIdxs.slice(0, Math.min(sampleN, chunkIdxs.length));
    const perChunk = [];
    log(`抽样对比检查：随机抽取 ${sampledIdxs.length}/${keptByChunk.size} 个块（judge: ${sampleModel.modelName}）`);
    for (const idx of sampledIdxs) {
      if (stop.stopped) break;
      const localQs = keptByChunk.get(idx);
      const content = localQs[0].chunkContent;
      const sTok = newTokenStats(); // 本块抽样调用的 usage，并入 tokensByChunk[idx]
      const sUsage = (stage) => (u, fr) => recordUsage(sTok, stage, u, fr);
      try {
        // a) judge 对同一片段独立生成参考问题（遗留通用模板，数量对齐本地问题数）
        const refPrompt = buildQuestionPrompt({ tpl: legacyTpl, lang: legacyLang, pair: { name: "general", prompt: "", fallback: true }, content, want: localQs.length });
        const refOut = await chatCompletion(sampleModel, refPrompt, { timeoutMs: 600000, signal, tokens, stage: `抽样参考(块${idx})`, onUsage: sUsage(`抽样参考(块${idx})`) });
        const refParsed = extractJson(refOut);
        const reference = Array.isArray(refParsed) ? parseGenItems(refParsed).map((it) => it.question).filter(Boolean) : [];
        if (!reference.length) throw new Error("参考问题生成为空");
        // b) 逐条对比打分
        const cmpOut = await chatCompletion(
          sampleModel,
          fillTemplate(SAMPLE_COMPARE_PROMPT, {
            local: JSON.stringify(localQs.map((q, i) => ({ index: i + 1, question: q.question })), null, 1),
            reference: JSON.stringify(reference.map((r, i) => ({ index: i + 1, question: r })), null, 1),
          }),
          { timeoutMs: 300000, signal, tokens, stage: `抽样对比(块${idx})`, onUsage: sUsage(`抽样对比(块${idx})`) }
        );
        const verdicts = extractJson(cmpOut);
        if (!Array.isArray(verdicts)) throw new Error("对比输出不是 JSON 数组");
        let scoreSum = 0;
        let scored = 0;
        let covered = 0;
        localQs.forEach((q, i) => {
          const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
          if (!v) return;
          const score = Math.max(1, Math.min(5, Number(v.score) || 0));
          q.sampleCheck = { score, covered: v.covered === true, reason: String(v.reason || "").slice(0, 200), referenceCount: reference.length };
          if (score > 0) { scoreSum += score; scored++; }
          if (v.covered === true) covered++;
        });
        const meanScore = scored ? Math.round((scoreSum / scored) * 10) / 10 : null;
        perChunk.push({
          chunkIndex: idx,
          chunkName: localQs[0].chunkName,
          localCount: localQs.length,
          referenceCount: reference.length,
          scored,
          meanScore,
          coverageRate: scored ? Math.round((covered / scored) * 100) : null,
        });
        log(`  块 ${idx} 抽样对比：本地 ${localQs.length} 问 vs 参考 ${reference.length} 问 → 均分 ${meanScore}，覆盖 ${perChunk[perChunk.length - 1].coverageRate}%`);
      } catch (e) {
        perChunk.push({ chunkIndex: idx, chunkName: localQs[0].chunkName, localCount: localQs.length, error: e.message });
        log(`  块 ${idx} 抽样对比失败：${e.message}`);
      }
      if (sTok.calls > 0) {
        tokensByChunk[idx] = mergeTokenStats(tokensByChunk[idx] || { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, missingUsage: 0 }, sTok);
      }
    }
    const scoredAll = kept.filter((q) => q.sampleCheck && q.sampleCheck.score > 0);
    sampleSummary = {
      model: sampleModel.modelName,
      sampledChunks: sampledIdxs.length,
      totalChunks: keptByChunk.size,
      questionsScored: scoredAll.length,
      meanScore: scoredAll.length ? Math.round((scoredAll.reduce((s, q) => s + q.sampleCheck.score, 0) / scoredAll.length) * 10) / 10 : null,
      coverageRate: scoredAll.length ? Math.round((scoredAll.filter((q) => q.sampleCheck.covered).length / scoredAll.length) * 100) : null,
      perChunk,
    };
    log(`抽样对比汇总：${scoredAll.length} 问已评分，均分 ${sampleSummary.meanScore}，参考覆盖率 ${sampleSummary.coverageRate}%`);
  } else if (settings.pipeline.sampleCheck.enabled) {
    log("抽样对比检查跳过：judge 模型未配置接口地址");
  }
  if (stop.stopped) stats.partial = true;

  // 4. 落盘（每个问题行必须携带来源块 index/name/content，见 toQuestionRow 的强校验）
  // 输出顺序：Level 1 → Level 2 → Level 3（同层保持计划/生成顺序；追问跟随父问题）
  questions.sort((a, b) => {
    const ca = Number(a.chunkIndex) || 0;
    const cb = Number(b.chunkIndex) || 0;
    if (ca !== cb) return ca - cb;
    const la = Number(a.complexityLevel) || 1;
    const lb = Number(b.complexityLevel) || 1;
    if (la !== lb) return la - lb;
    return String(a.planId || "").localeCompare(String(b.planId || ""));
  });
  const rows = questions.map((q, i) => toQuestionRow(q, i, stem));
  // followTo 由临时 id 解析为最终问题 id（父问题在 -q-all 中即使被剔除也可定位）
  const idByTemp = new Map(rows.map((r) => [r.tempId, r.id]).filter(([k]) => k));
  for (const r of rows) {
    if (r.followTo) r.followTo = idByTemp.get(r.followTo) || null;
    if (r.qOverlapGlobal && r.qOverlapGlobal.dupOf) {
      r.qOverlapGlobal.dupOf = idByTemp.get(r.qOverlapGlobal.dupOf) || r.qOverlapGlobal.dupOf;
    }
    delete r.tempId;
  }
  // 4.4 自查修正（可选）：对格式自查拒绝的问题，按 chunk+视角整块用遗留模板重跑一次；
  // 重跑后只再自查一次，不继续修正。最终 q/q-all 直接使用修正后的 rows。
  let correctionData = null;
  const selfCorrectOn = settings.pipeline.selfCorrect?.enabled !== false;
  if (selfCorrectOn) {
    const before = summarizeRows(rows);
    const blocks = collectCorrectionBlocks(rows);
    const blockResults = [];
    const fmtLlmOn = settings.pipeline.formatCheck?.enabled !== false && judgeModel && judgeModel.endpoint;
    const fmtBatch = Math.max(2, Math.min(200, Number(settings.pipeline.formatCheck?.batchSize) || 16));
    log(`自查修正：格式自查拒绝 ${before.selfCheckRejected} 问，涉及 ${blocks.length} 个 chunk+视角块${blocks.length ? "，开始整块重跑" : ""}`);

    for (const block of blocks) {
      if (stop.stopped) break;
      const chunk = chunks.find((c) => c.index === block.chunkIndex);
      const pair = block.gaPair ? resolvePerspectiveDef(block.gaPair, settings) : null;
      const result = {
        chunkIndex: block.chunkIndex,
        gaPair: block.gaPair,
        total: block.total,
        firstRound: block.firstRound,
        rejected: block.rejected,
        reasons: block.reasons,
        oldTotal: 0,
        want: Math.max(1, block.firstRound || 1),
        newTotal: 0,
        newKept: 0,
        newExcluded: 0,
        status: "skipped",
        tokens: null,
        error: "",
        note: "",
        newFailures: [],
      };
      if (!chunk || !pair || !String(chunk.content || "").trim()) {
        result.status = "missing";
        result.error = !chunk ? "找不到来源块" : !pair ? "找不到视角定义" : "来源块为空";
        blockResults.push(result);
        continue;
      }
      const oldRows = rows.filter((r) => r.chunkIndex === chunk.index && (r.gaPair || "general") === (block.gaPair || "general"));
      result.oldTotal = oldRows.length;
      const chunkBody = String(chunk.content || "").trim();
      const chunkPreamble = chunk.premise ? contextPreambleBlock(chunk.premise, legacyLang) : "";
      const chunkContent = questionChunkContent(chunkBody, chunk.premise, appendToChunk);
      const prompt = buildQuestionPrompt({ tpl: legacyTpl, lang: legacyLang, pair, content: chunkBody, want: result.want, contextPreamble: chunkPreamble, roleGuide: "" });
      recordPromptInstance({ chunk, stage: `自查修正(${pair.name})`, chars: chunkBody.length, quota: result.want, premiseChars: chunkPreamble.length, prompt });
      const corrTok = newTokenStats();
      let parsed = null;
      let genUsage = null;
      for (let attempt = 1; attempt <= 2 && !parsed; attempt++) {
        try {
          const out = await chatCompletion({ ...qModel, maxTokens: Math.max(Number(qModel.maxTokens) || 2048, Math.ceil(result.want * 140 + 500)) }, prompt, {
            timeoutMs: 600000,
            signal,
            tokens,
            stage: `自查修正生成(块${chunk.index}:${pair.name})`,
            onUsage: (u, fr) => {
              genUsage = u;
              recordUsage(corrTok, `自查修正生成(块${chunk.index}:${pair.name})`, u, fr);
            },
          });
          parsed = extractJson(out);
        } catch (e) {
          if (stop.stopped) break;
          if (attempt === 2) result.error = e.message;
          else await sleep(3000);
        }
      }
      if (stop.stopped) {
        result.status = "stopped";
        blockResults.push(result);
        break;
      }
      const genItems = Array.isArray(parsed) ? parseGenItems(parsed).slice(0, result.want) : [];
      if (!genItems.length) {
        result.status = parsed ? "empty" : "generation_failed";
        result.error = result.error || (parsed ? "模型未返回可用问题" : "生成失败");
        if (corrTok.calls) tokensByChunk[chunk.index] = mergeTokenStats(tokensByChunk[chunk.index] || newTokenStats(), corrTok);
        result.tokens = { calls: corrTok.calls, promptTokens: corrTok.promptTokens, completionTokens: corrTok.completionTokens, totalTokens: corrTok.totalTokens };
        blockResults.push(result);
        continue;
      }
      const newQs = [];
      for (const it of genItems) {
        const ev = autoEvidence(it.question, chunkBody);
        const seq = newQs.length + 1;
        newQs.push({
          question: it.question,
          label: "",
          perspective: pair.name,
          gaPair: pair.name,
          knowledgeTargets: oldRows[0] && Array.isArray(oldRows[0].knowledgeTargets) ? oldRows[0].knowledgeTargets : [],
          track: pair.track || "non-math",
          turn: 1,
          tempId: `sc${chunk.index}-${pair.name}-${seq}`,
          parentTemp: null,
          chunkIndex: chunk.index,
          chunkName: chunk.summary || `${stem}-chunk-${chunk.index}`,
          chunkContent: chunkContent,
          evidence: ev ? { id: `se${chunk.index}-${pair.name}-${seq}`, quote: ev, auto: true } : null,
        });
      }
      assignQuestionShares(genUsage, newQs);
      runFormatCheck(newQs);
      if (fmtLlmOn) {
        for (const batch of batchesOf(newQs, fmtBatch)) {
          if (stop.stopped) break;
          const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, turn: 1 }));
          try {
            const out = await chatCompletion(
              judgeModel,
              fillTemplate(FORMAT_CHECK_PROMPT, { questions: JSON.stringify(payload, null, 1) }),
              {
                timeoutMs: 180000,
                signal,
                tokens,
                stage: `自查修正复核(块${chunk.index}:${pair.name})`,
                onUsage: (u, fr) => recordUsage(corrTok, `自查修正复核(块${chunk.index}:${pair.name})`, u, fr),
              }
            );
            const verdicts = extractJson(out);
            if (Array.isArray(verdicts)) {
              batch.forEach((q, i) => {
                const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
                q.formatLlm = v
                  ? { keep: v.keep !== false, issue: String(v.issue || "").slice(0, 120), reason: String(v.reason || "").slice(0, 200) }
                  : null;
              });
            }
          } catch (e) {
            if (!stop.stopped) log(`  自查修正复核失败（块${chunk.index}:${pair.name}，保留重跑结果）：${e.message}`);
          }
        }
      }
      for (const q of newQs) {
        if (q.formatCheck && q.formatCheck.ok === false) {
          q.excluded = true;
          q.excludedBy = "format";
        } else if (q.formatLlm && q.formatLlm.keep === false) {
          q.excluded = true;
          q.excludedBy = "formatLlm";
        }
      }
      let nextId = rows.reduce((m, r) => Math.max(m, Number((String(r.id).match(/-q(\d+)$/) || [])[1]) || 0), 0) + 1;
      const newRows = newQs.map((q) => {
        const r = toQuestionRow(q, rows.length, stem);
        r.id = `${stem}-q${nextId++}`;
        r.followTo = null;
        delete r.tempId;
        return r;
      });
      const insertAt = oldRows.length ? Math.max(0, rows.indexOf(oldRows[0])) : rows.length;
      for (const old of oldRows) {
        const idx = rows.indexOf(old);
        if (idx >= 0) rows.splice(idx, 1);
      }
      rows.splice(Math.min(insertAt, rows.length), 0, ...newRows);
      if (corrTok.calls) tokensByChunk[chunk.index] = mergeTokenStats(tokensByChunk[chunk.index] || newTokenStats(), corrTok);
      result.status = stop.stopped ? "partial" : "replaced";
      result.newTotal = newRows.length;
      result.newKept = newRows.filter((r) => !r.excluded).length;
      result.newExcluded = newRows.filter((r) => r.excluded).length;
      result.tokens = { calls: corrTok.calls, promptTokens: corrTok.promptTokens, completionTokens: corrTok.completionTokens, totalTokens: corrTok.totalTokens };
      result.newFailures = newRows
        .filter((r) => r.excludedBy === "format" || r.excludedBy === "formatLlm")
        .map((r) => ({
          question: r.question,
          excludedBy: r.excludedBy,
          reason: r.excludedBy === "format" ? (r.formatCheck.hits || []).join("；") : `${r.formatLlm.issue || ""}${r.formatLlm.reason ? ` ${r.formatLlm.reason}` : ""}`.trim(),
        }));
      result.note = `整块替换（旧 ${oldRows.length} 问，含旧追问；新 ${newRows.length} 问）`;
      blockResults.push(result);
      log(`  自查修正块 ${chunk.index}/${pair.name}：旧 ${oldRows.length} 问 → 新 ${newRows.length} 问（保留 ${result.newKept}，剔除 ${result.newExcluded}）`);
    }
    const after = summarizeRows(rows);
    correctionData = {
      stem,
      createdAt: nowIso(),
      enabled: true,
      generationModel: qModel.modelName || qModel.modelId || "",
      judgeModel: judgeModel?.modelName || judgeModel?.modelId || "",
      generationPromptMd5: md5(legacyTpl),
      formatPromptMd5: md5(FORMAT_CHECK_PROMPT),
      formatPrompt: FORMAT_CHECK_PROMPT,
      before,
      after,
      blocks: blockResults,
    };
    try {
      fs.writeFileSync(paths.correction, correctionMarkdown(correctionData), "utf8");
    } catch (e) {
      log(`自查修正报告写出失败（不影响问题产物）：${e.message}`);
    }
    log(`自查修正汇总：${before.selfCheckRejected} 问被格式自查拒绝，重跑 ${blockResults.filter((b) => b.status === "replaced").length}/${blockResults.length} 块；保留 ${before.kept} → ${after.kept}，剔除 ${before.excluded} → ${after.excluded}`);
  } else {
    try { fs.rmSync(paths.correction, { force: true }); } catch { /* 清理旧报告失败不影响运行 */ }
    log("自查修正：已关闭（设置 pipeline.selfCorrect.enabled=false）");
  }
  stats.questions = rows.length;
  stats.kept = rows.filter((r) => !r.excluded).length;
  stats.excluded = rows.filter((r) => r.excluded).length;
  const keptRows = rows.filter((r) => !r.excluded);
  const perspectiveNames = [...new Set([...PERSPECTIVES.map((p) => p.name), ...rows.map((r) => r.gaPair)])];
  const relationStats = {
    candidatePairs: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.pairCandidates || 0), 0),
    llmAcceptedPairs: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.llmAcceptedPairs || 0), 0),
    selectedPairs: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.selectedPairs || 0), 0),
    validatedPairs: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.validatedEdges || 0), 0),
    rejectedPairs: 0,
    unselectedPairs: 0,
    approvedPairQuestions: knowledgeRows.reduce((n, k) => n + (k.pairVerdicts || []).filter((v) => v.selectedForGraph && v.pairwiseQuestionWorthy).length, 0),
    candidateIntegrationGroups: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.multiGroupCandidates || 0), 0),
    approvedIntegrationGroups: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.approvedGroups || 0), 0),
    rejectedIntegrationGroups: knowledgeRows.reduce((n, k) => n + (k.plan?.candidateStatistics?.multiGroupCandidates || 0) - (k.plan?.candidateStatistics?.approvedGroups || 0), 0),
  };
  relationStats.rejectedPairs = Math.max(0, relationStats.candidatePairs - relationStats.llmAcceptedPairs);
  relationStats.unselectedPairs = Math.max(0, relationStats.llmAcceptedPairs - relationStats.selectedPairs);
  const fullStats = buildStats({ questions: rows, gaPairNames: perspectiveNames, sampleSummary, planStats: relationStats });
  fullStats.tokens = { ...tokens, byStage: { ...tokens.byStage }, byChunk: tokensByChunk };
  const writeJsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  // Stage 1/2 中间产物落盘（供独立检视每个阶段的结果）
  writeJsonl(paths.knowledge, knowledgeRows);
  writeJsonl(
    paths.plan,
    knowledgeRows.map((k) => ({
      chunkIndex: k.chunkIndex,
      chunkName: k.chunkName,
      ...(k.plan || {}),
      tokens: k.tokens,
    }))
  );
  writeStatusFile(paths.status, rows, fullStats.tokens); // 精简状态：仅 q + 保留/剔除 + 重合对象 + token
  writeJsonl(paths.qAll, rows); // 全部（含剔除，浏览/审阅用）
  writeJsonl(paths.q, keptRows); // q-a 契约：仅保留的问题

  // 参考文献快照转发：md-chunks 的 -refs.json（与原文解耦，q-a 注入引用附表用）
  const upstreamRefsPath = path.join(path.dirname(chunksPath), stem + "-refs.json");
  if (fs.existsSync(upstreamRefsPath)) {
    fs.copyFileSync(upstreamRefsPath, paths.refs);
  }

  fs.writeFileSync(paths.stats, JSON.stringify({ stem, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");

  // 4.5 离线审阅文件（逐块 Stage 1/2 判断 + 问题清单；剔除问题 ❌ 标注 + 统计表）
  writeReviewFile(paths, {
    stem,
    inputPath: chunksPath,
    chunks,
    questions: rows,
    gaPairs: perspectiveNames,
    stats: fullStats,
    knowledgeRows,
  });

  // 4.6 审计报告：三阶段提示词快照 + 全部问题 + 逐项检查判定链（Markdown 人读 / JSON 结构化）
  const durationSec = Math.round((Date.now() - started) / 1000);
  try {
    const auditData = buildAuditData({
      stem,
      inputPath: chunksPath,
      outDir,
      createdAt: nowIso(),
      durationSec,
      lang: legacyLang,
      flow: "knowledge-driven",
      settings,
      chunks,
      rows,
      stats: fullStats,
      tokens: fullStats.tokens,
      promptAudit,
      knowledgeRows,
    });
    writeAuditFiles(paths, auditData);
  } catch (e) {
    log(`审计报告生成失败（不影响问题产物）：${e.message}`);
  }

  const byGa = {};
  for (const r of keptRows) byGa[r.gaPair] = (byGa[r.gaPair] || 0) + 1;
  const stageKeys = ["knowledge_extraction","individual_assessment","pair_candidate_screening","pair_validation","multi_candidate_discovery","multi_validation","individual_generation","pairwise_generation","multi_generation"];
  const aggregateStage = (key) => {
    const vals = knowledgeRows.map((k) => k.plan?.stageStatus?.[key]).filter(Boolean);
    if (!vals.length) return "not_started";
    if (vals.every((v) => v === "completed")) return "completed";
    if (vals.some((v) => v === "failed")) return "failed";
    if (vals.some((v) => v === "partial")) return "partial";
    return "not_started";
  };
  const workflowStages = Object.fromEntries(stageKeys.map((k) => [k, { status: aggregateStage(k) }]));
  workflowStages.format_check = { status: settings.pipeline.formatCheck?.enabled !== false ? "completed" : "skipped" };
  workflowStages.manual_review = { status: "pending", accepted: 0, rejected: 0, edited: 0 };
  const workflow = {
    status: "awaiting_manual_review",
    stages: workflowStages,
    overlapAudit: null,
    updatedAt: nowIso(),
  };
  fs.writeFileSync(
    paths.meta,
    JSON.stringify(
      {
        tool: "chunks-q",
        version: 3,
        pipeline: "complexity-driven",
        schemaVersion: 1,
        stem,
        input: chunksPath,
        outDir,
        createdAt: nowIso(),
        durationSec,
        language: legacyLang,
        flow: "knowledge-driven",
        flowSource: "knowledge pipeline v2",
        partial: stats.partial,
        models: {
          question: qModel.modelName,
          questionMaxTokens: qModel.maxTokens ?? null,
          overlap: settings.pipeline.qOverlap.enabled ? overlapModel && overlapModel.modelName : null,
          judge: settings.pipeline.questionCheck.enabled ? judgeModel && judgeModel.modelName : null,
          sample: settings.pipeline.sampleCheck.enabled ? sampleModel && sampleModel.modelName : null,
        },
        promptMd5: {
          knowledgeExtraction: md5(KNOWLEDGE_ANALYSIS_PROMPT_EN),
          individualAssessment: md5(INDIVIDUAL_VALUE_ASSESSMENT_PROMPT_EN),
          pairValidation: md5(PAIRWISE_RELATION_VALIDATION_PROMPT_EN),
          multiValidation: md5(MULTI_KNOWLEDGE_GROUP_VALIDATION_PROMPT_EN),
          individualGeneration: md5(INDIVIDUAL_QUESTION_GENERATION_PROMPT_EN),
          pairwiseGeneration: md5(PAIRWISE_QUESTION_GENERATION_PROMPT_EN),
          multiGeneration: md5(MULTI_KNOWLEDGE_QUESTION_GENERATION_PROMPT_EN),
        },
        taskConfig: settings.taskConfig,
        tokens: fullStats.tokens,
        docProfile: profile,
        logicTree: upstreamLogicTree,
        legacyPerspectives: PERSPECTIVES.map((p) => ({ name: p.name, prompt: p.prompt, label: p.label })),
        quota: { mode: "character-to-knowledge-point", knowledgePointLength: quotaN, note: "配额只引导 Step 1 知识提取；问题数由个体评估与关系图决定" },
        relationshipStatistics: fullStats.relationshipStatistics,
        byComplexity: fullStats.byComplexity,
        refCount: (meta && meta.refCount) ?? null,
        counts: { ...stats, byGa },
        gaUsed: [...new Set(rows.map((r) => r.gaPair))],
        workflow,
        files: {
          questions: path.basename(paths.q),
          questionsAll: path.basename(paths.qAll),
          knowledge: path.basename(paths.knowledge),
          plan: path.basename(paths.plan),
          refs: path.basename(paths.refs),
          review: path.basename(paths.review),
          stats: path.basename(paths.stats),
          audit: path.basename(paths.audit),
          auditJson: path.basename(paths.auditJson),
          correction: path.basename(paths.correction),
          status: path.basename(paths.status),
          pipelineRef: path.basename(paths.pipelineRef),
        },
        selfCorrect: correctionData
          ? { before: correctionData.before, after: correctionData.after, blocks: correctionData.blocks.length }
          : null,
      },
      null,
      2
    ),
    "utf8"
  );
  log(
    `已写出：${path.basename(paths.q)}（保留 ${keptRows.length}/${rows.length} 问）、${path.basename(paths.qAll)}、${path.basename(paths.knowledge)}、${path.basename(paths.plan)}、${path.basename(paths.stats)}、${path.basename(paths.review)}、${path.basename(paths.audit)}、${path.basename(paths.auditJson)}、${path.basename(paths.status)} → ${outDir}`
  );
  log(`工作流状态：awaiting_manual_review —— 候选问题已就绪，请在浏览区人工审阅（接受/拒绝/编辑）；重合度复核可按需手动运行`);
  if (keptRows.length === 0) {
    throw new Error("所有问题都被检查剔除（可调低 Q 检查阈值，或在浏览区人工复核被剔除问题）；完整结果见 -q-all.jsonl 与 -q-stats.json");
  }
  // 运行途中按了停止：即使全部写完也视为取消，清理本次产物
  if (stop.stopped) {
    cleanPartial();
    throw new Error("已停止：本次运行已取消，未完成产物已清理");
  }

  // 全部块已合并进最终产物：清理分块缓存（中途停止/报错时保留供断点续跑与运行中浏览）
  if (fs.existsSync(partsDir)) {
    try {
      fs.rmSync(partsDir, { recursive: true, force: true });
      log(`全部分块已合并，清理分块缓存 ${path.basename(partsDir)}/`);
    } catch {
      /* 清理失败不影响产物 */
    }
  }

  return {
    ok: true,
    stem,
    paths,
    stats: { ...stats, byGa, fullStats },
    logicTree: upstreamLogicTree,
    workflow,
    knowledgePoints: knowledgeRows.reduce((n, k) => n + k.points.length, 0),
    complexityPlans: knowledgeRows.length,
    planItems: knowledgeRows.length, // legacy count alias
  };
}

/** 浏览接口共用：读取已有问题文件并按块归组（旧产物无 q-all 时回退只读保留的问题） */
function loadQuestionRows(paths) {
  let questions = loadQuestionsFile(paths.qAll);
  let questionsFrom = "all";
  if (!questions.length && fs.existsSync(paths.q)) {
    questions = loadQuestionsFile(paths.q);
    questionsFrom = "kept";
  }
  return { questions, questionsFrom };
}

module.exports = {
  processDocument,
  loadChunksInput,
  selectChunksByIndex,
  questionTemplateFor,
  loadQuestionRows,
  chainEligible,
  buildQuestionPrompt,
  parseGenItems,
  toQuestionRow,
  buildStats,
  assignQuestionShares,
  mergeTokenStats,
  runFormatCheck,
  formatCheckQuestion,
  seededShuffle,
  partFileName,
  knowledgeCacheFileName,
  writePartRows,
  loadPartRows,
  writeKnowledgeCache,
  loadKnowledgeCache,
};
