"use strict";

/**
 * chunks-q 流水线：上游 md-chunks 的 <stem>-chunks.jsonl → GA 分配（角色 + 数学触发）
 *   → 逐块 × 该块生效 GA 生成问题 → 重合度自查（primary 本地模型）→ Q 检查（judge 打分）
 *   → 抽样对比检查 → 落盘。
 *
 * 输入契约（md-chunks 产物）：
 *   <stem>-chunks.jsonl  每行 {index, summary, charLen, content, role, skipGen, premise, premiseRefs}
 *                        （旧产物自带 gas 字段则沿用，不再重新分配）；同目录
 *                        <stem>-chunks-meta.json（可选，提供 docProfile/logicTree/refCount）、
 *                        <stem>-refs.json（可选，转发为 -q-refs.json）
 *
 * 阶段（设置可开关/调参）：
 *   1 questionGen   问题生成（逐块×逐 GA 调 LLM，提示词可编辑；merged 模式每块一次调用）
 *   2 qOverlap      重合度自查（本地模型逐块判断问题方向是否重合过高；失败不误杀）
 *   3 questionCheck Q 检查（judge 模型对每问打分，低于阈值剔除；评审失败不误杀）
 *   4 sampleCheck   抽样对比检查（judge 模型对抽中块独立生成参考问题，与本地问题逐条
 *                   对比打分；只记录结果不剔除，供人工根据统计判断质量）
 *
 * 产物（<outDir>/ = <stem>-q/，与原 md-q 的 q-a 输入契约一致）：
 *   <stem>-q.jsonl            保留的问题（q-a 的输入契约）：{id, question, label, gaPair, track,
 *                             turn/followTo/followKind/series, chunkIndex, chunkName, chunkContent,
 *                             evidence:{id,quote,auto}, qCheck, qOverlap, sampleCheck, excluded...}
 *   <stem>-q-all.jsonl        全部问题（含被剔除的，excluded=true + excludedBy 原因，供浏览标红）
 *   <stem>-q-stats.json       统计表单：总计数、各 GA pair 计数、自查/抽样结果汇总、tokens
 *   <stem>-q-refs.json        统一参考文献表快照（自 md-chunks 的 -refs.json 转发）
 *   <stem>-q-meta.json        运行元数据
 *   <stem>-q-review.md        分块+问题离线浏览文件（剔除问题带 ❌ 标注，含统计表）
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
  extractJson,
  fillTemplate,
  gaInstructionBlock,
  applyGaInstruction,
  contextPreambleBlock,
  roleGuideBlock,
  buildMergedQuestionPrompt,
} = require("./prompts");
const { verifyEvidence, autoEvidence, normText, questionChunkContent, seededShuffle, batchesOf } = require("./qutil");
const { ROLE_LABELS, trackOf, assignGasFactual, defaultGaMode } = require("./ga");
const { chunksStem, outputPaths } = require("./scanner");
const { loadChunksFile, loadQuestionsFile, writeReviewFile } = require("./review");
const { sleep, nowIso, clip } = require("./util");

function md5(s) {
  return crypto.createHash("md5").update(String(s)).digest("hex");
}

function questionTemplateFor(settings) {
  const lang = settings.language === "zh-CN" ? "zh-CN" : "en";
  const tpl = settings.prompts && settings.prompts[lang];
  if (!tpl || !tpl.includes("{{text}}") || !tpl.includes("{{number}}")) {
    throw new Error("问题生成提示词缺少 {{text}} / {{number}} 占位符");
  }
  return { lang, tpl };
}

/** 启用的 GA pair 列表（AI 对比提示词用）；一个都没配时回退到单一 general 角度 */
function resolveGaPairs(settings) {
  const list = (settings.gaPairs || []).filter((p) => p && String(p.name || "").trim() && p.enabled !== false);
  if (list.length) return list;
  return [{ name: "general", prompt: "", fallback: true }];
}

/** 组装某块×某角度的问题生成提示词（旧模板无占位符时自动补拼角度/角色/前提块） */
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

/** 解析生成输出（兼容对象 {question, evidence} 与旧纯字符串两种形态） */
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
 * 元信息，不适合微调/benchmark 语料。英文按词边界，中文直接子串。与 prompts.js 各模板
 * Constraints 第 3/4 条同步维护。
 */
const FORMAT_VIOLATION_PATTERNS = [
  { re: /\b(in|from|according to|based on)\s+the\s+(passage|text|textbook|book|chapter|section|paragraph|excerpt|fragment|article|paper|document|source|material)\b/i, label: "in/from the passage·text 等来源指向" },
  { re: /\b(this|that|above|following)\s+(passage|text|textbook|book|chapter|section|paragraph|excerpt|fragment)\b/i, label: "this/the passage·text 等来源指向" },
  { re: /\bthe\s+(passage|text|fragment|excerpt|article)\s+(state|states|describe|describes|mention|mentions|define|defines|explain|explains|say|says|note|notes|claim|claims|argue|argues|discuss|discusses|provide|provides|give|gives|indicate|indicates)\b/i, label: "the passage states 类表述" },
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
 * 问题行构造（溯源保证）：每个问题必须携带来源块 index/name/content。
 * chunkContent 为空时抛错——宁可失败也不产出无法溯源的问题行。
 */
function toQuestionRow(q, i, stem) {
  const row = {
    id: `${stem}-q${i + 1}`,
    question: q.question,
    label: q.label || "",
    gaPair: q.gaPair || "general",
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
    qOverlapGlobal: q.qOverlapGlobal || null, // 跨块重合度自查结果（全局轮次；旧产物无）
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
// 分块缓存（断点续跑）：<outDir>/<stem>-q-parts/chunk-<index>-<内容哈希>.jsonl
// 每块的问题（含重合度自查标记，Q 检查/抽样仍在合并后统一跑）在该块处理完时即刻落盘，
// 运行中断后重跑可跳过已完成的块；全部合并成功后整目录清理。内容哈希入文件名：
// 上游分块内容变化后旧缓存自然失配（不命中即重新生成）。
// ---------------------------------------------------------------------------

/** 分块缓存文件名（内容哈希前 8 位；同一块内容变化 → 新文件名 → 缓存失效） */
function partFileName(chunkIndex, content) {
  return `chunk-${chunkIndex}-${md5(String(content || "")).slice(0, 8)}.jsonl`;
}

/** 写单块缓存（空数组也写：标记该块已处理完，重跑时不再生成） */
function writePartRows(file, rows) {
  fs.writeFileSync(file, (rows || []).map((r) => JSON.stringify(r)).join("\n") + ((rows || []).length ? "\n" : ""), "utf8");
}

/**
 * 读单块缓存：文件存在且逐行可解析、每行 chunkIndex 与当前块一致 → 返回行数组（可为空数组）；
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

/** 统计表单构造：总计数 + 各 GA pair 计数 + 抽样汇总 */
function buildStats({ questions, gaPairNames, sampleSummary }) {  const byGa = {};
  for (const name of gaPairNames) {
    byGa[name] = { generated: 0, kept: 0, excluded: 0, overlapFlagged: 0, sampled: 0, sampleScoreSum: 0 };
  }
  for (const q of questions || []) {
    const g = (byGa[q.gaPair || "general"] = byGa[q.gaPair || "general"] || {
      generated: 0, kept: 0, excluded: 0, overlapFlagged: 0, sampled: 0, sampleScoreSum: 0,
    });
    g.generated++;
    if (q.excluded) g.excluded++;
    else g.kept++;
    if (q.qOverlap && q.qOverlap.keep === false) g.overlapFlagged++;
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
  const byTrack = { math: { generated: 0, kept: 0, excluded: 0 }, "non-math": { generated: 0, kept: 0, excluded: 0 } };
  const byTurn = {};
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
    seriesCount: new Set((questions || []).filter((q) => q.series).map((q) => q.series)).size,
    excludedByOverlap: (questions || []).filter((q) => q.excludedBy === "overlap").length,
    overlapChecked,
    overlapFlagged,
    byTrack,
    byTurn,
    byGa,
    sampleCheck: sampleSummary || null,
  };
}

/**
 * 读取上游产物：chunks.jsonl（必需）+ chunks-meta.json（可选，docProfile/logicTree/gaLibrary）。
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
    if (!Array.isArray(c.gas)) c.gas = [];
    if (!Array.isArray(c.premiseRefs)) c.premiseRefs = [];
  });
  let meta = null;
  const metaPath = path.join(path.dirname(chunksPath), stem + "-chunks-meta.json");
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    log(`未找到上游元数据 ${path.basename(metaPath)}（docProfile/logicTree 用默认值）`);
  }
  const profile = (meta && meta.docProfile) || { docType: "research", docLabel: "", flow: "research", source: "default (upstream chunks-meta.json missing, treated as research)" };
  return { stem, chunkRows, meta, profile, upstreamLogicTree: (meta && meta.logicTree) || null, upstreamGaLibrary: (meta && meta.gaLibrary) || null };
}

/**
 * 逐块 GA 分配（pipeline 与提示词预览共用，保证两者看到的策略一致）。
 * factual 专版固定策略：所有块同一套非数学 GA（factualFlow.gaNames）+ 数学触发，不做角色差异。
 * @returns {{flow:"factual", source:string, mathOn:boolean}}
 */
function assignChunkGas(chunks, settings) {
  for (const c of chunks) {
    if (c.skipGen) {
      c.gas = [];
      continue;
    }
    c.gas = assignGasFactual(String(c.content || ""), settings);
  }
  return { flow: "factual", source: "factual fixed strategy" };
}

/**
 * 处理单篇文献（问题侧）。
 * @param {Object} p
 * @param {string} p.chunksPath 上游 md-chunks 的 <stem>-chunks.jsonl 路径
 * @param {string} p.outDir   输出目录（自动创建，约定 <stem>-q/）
 * @param {Object} p.settings 完整 settings
 * @param {string} [p.stem]   覆盖产物 stem（默认从 chunks 文件名解析）
 * @param {Function} p.log    (line)=>void 进度日志
 * @param {Object} [p.stop]   {stopped:boolean, abort} 停止信号
 * @param {boolean} [p.force] 覆盖模式：true 时忽略分块缓存，全部块重新生成
 */
async function processDocument({ chunksPath, outDir, settings, stem: stemOverride, log = () => {}, stop = { stopped: false }, force = false }) {
  const started = Date.now();
  const { stem: parsedStem, chunkRows, meta, profile, upstreamLogicTree, upstreamGaLibrary } = loadChunksInput(chunksPath, log);
  const stem = stemOverride || parsedStem;
  const paths = outputPaths(outDir, stem);
  const stats = { stem, chunks: 0, questions: 0, kept: 0, excluded: 0, partial: false };
  fs.mkdirSync(outDir, { recursive: true });
  const partsDir = path.join(outDir, stem + "-q-parts"); // 分块缓存目录（断点续跑 + 运行中浏览；成功合并后清理）
  fs.mkdirSync(partsDir, { recursive: true });
  const signal = stop && stop.abort ? stop.abort.signal : undefined;
  const tokens = newTokenStats(); // 本文件的 token 消耗统计（按阶段）
  const tokensByChunk = {}; // 按块归属的 token 消耗（生成/追问/重合度/抽样；浏览页按块展示）
  const multiTurn = settings.pipeline.multiTurn || {};
  const mergedMode = settings.pipeline.questionGen?.merged !== false;
  // 生成调用 max_tokens 自动提升：估算输出（问题数 × ~140 tok + JSON 开销）不足时抬到需求值。
  // 不设硬上限——推理型模型（思考计入 max_tokens）与用户显式配置的大值都应放行，由 API 侧按模型上限自行钳制
  const outTokensFor = (nQuestions) => Math.ceil(nQuestions * 140 + 500);
  const callMaxTokens = (nQuestions) => Math.max(Number(qModel.maxTokens) || 2048, outTokensFor(nQuestions));
  const ANGLE_CYCLE = { math: ["premise", "whatif", "deepen"], "non-math": ["premise", "deepen", "transfer"] };
  const multiTurnOn = multiTurn.enabled !== false;
  const appendToChunk = settings.taskConfig?.derivationContext?.appendToChunk !== false;

  /** 停止时清理本次运行写出的未完成产物（目录中其他文件不动；分块缓存保留供断点续跑） */
  const cleanPartial = () => {
    const files = [paths.q, paths.qAll, paths.refs, paths.meta, paths.stats, paths.review];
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
  const { lang, tpl } = questionTemplateFor(settings);

  // 0. 读取上游分块（md-chunks 已完成剥离参考文献 / 切分 / 角色化 / GA 分配 / 前提回溯）
  const chunks = chunkRows;
  stats.chunks = chunks.length;
  const genCount = chunks.filter((c) => !c.skipGen && String(c.content || "").trim()).length;
  log(
    `读取分块 ${path.basename(chunksPath)}：${chunks.length} 块（生成问题 ${genCount} 块，跳过 ${chunks.length - genCount} 块）` +
      `；策略 factual（教材/陈述性：所有块统一提示词）`
  );

  // 0.5 GA 分配（问题策略，本工具职责）：流程由 flowOverride/上游画像解析（research=角色→GA 表，
  // factual=统一 GA 集）；flowOverride 显式指定时强制重算，auto 时沿用上游旧产物自带 gas。
  const flowInfo = assignChunkGas(chunks, settings);
  const flow = flowInfo.flow;

  // 1. 问题生成（逐块 × 该块分配的 GA）+ 重合度自查（逐块，本地模型）
  if (!settings.pipeline.questionGen.enabled) throw new Error("questionGen 阶段被禁用：没有问题来源");
  // 模型服务预检：服务未启动/已僵死/显存被 ctx 池占满时，用明确报错拦住队列，
  // 而不是让第一个正式请求（压上濒死的 GPU/驱动）成为黑屏现场且无任何日志。
  log(`模型服务预检：${qModel.endpoint} …`);
  const probe = await preflightModel(qModel, { signal });
  if (!probe.ok) {
    throw new Error(
      `模型服务预检失败（${probe.detail}）。请检查：① llama-server 是否已启动；` +
        `② --ctx-size 是否过大导致 KV 池占满显存（320K 池需 40GB+，首次计算即可能触发驱动级黑屏，按最大分块调低到 ≤81920）；` +
        `③ 显示输出与 llama-server 同卡时，请为桌面预留显存（或把显示器接核显）。`
    );
  }
  log(`模型服务预检通过（${probe.detail}）`);
  const genLength = Math.max(200, settings.taskConfig.questionGenerationLength | 0 || 2000);
  const overlapEnabled = !!(settings.pipeline.qOverlap.enabled && overlapModel && overlapModel.endpoint);
  const overlapThreshold = Math.max(10, Math.min(100, Number(settings.pipeline.qOverlap.threshold) || 70));
  const allGas = [...new Set(chunks.filter((c) => !c.skipGen).flatMap((c) => (c.gas || []).map((g) => g.name)))];
  const enabledGa = (settings.gaPairs || []).filter((g) => g.enabled !== false);
  const gaModeOf = (g) => g.mode || defaultGaMode(g.name);
  const alwaysGa = enabledGa.filter((g) => gaModeOf(g) === "always").map((g) => g.name);
  const triggerGa = enabledGa.filter((g) => gaModeOf(g) === "trigger").map((g) => g.name);
  log(
    `GA 分配（factual 教材流程：每块必生成 [${alwaysGa.join("+")}] + 扫描命中才生成 [${triggerGa.join("+")}]）：${chunks
      .filter((c) => !c.skipGen)
      .map((c) => `${clip(c.summary || `块${c.index}`, 16)}[${(c.gas || []).map((g) => g.name).join("+") || "—"}]`)
      .join(", ") || "—"}${overlapEnabled ? `；重合度自查阈值 ${overlapThreshold}%` : "；重合度自查关闭"}`
  );
  const items = [];
  let resumedChunks = 0; // 命中分块缓存跳过生成的块数
  let freshChunks = 0; // 本次实际调用 LLM 生成的块数

  /** 重合度自查：对一块的全部问题（跨 GA pair）让本地模型判断方向重合度 */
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
    if (!force && fs.existsSync(partFile)) {
      const cached = loadPartRows(partFile, chunk.index);
      if (cached) {
        resumedChunks++;
        log(`  块 ${i + 1} 命中分块缓存（${path.basename(partFile)}，${cached.length} 问，含重合度标记），跳过生成`);
        items.push(...cached);
        continue;
      }
    }
    freshChunks++;
    let chunkGenFailed = false; // 本块存在生成调用彻底失败（重试后仍无输出）→ 不写缓存，重跑时重试
    // 前提包：生成时注入提示词（仅供理解）；按设置附加进 chunkContent（q-a 侧上下文自含前提）
    const preamble = row.premise ? contextPreambleBlock(row.premise, lang) : "";
    const content = questionChunkContent(body, row.premise, appendToChunk);
    if (row.premiseRefs.length) {
      log(`  块 ${i + 1} 前提回溯：${row.premiseRefs.map((r) => `${r.name}(Chunk ${r.chunkIndex})`).join("、")}`);
    }
    // factual 教材流程：所有块同一套提示词，不注入角色差异引导
    const roleGuide = "";
    // 强制数量：每 qgl 字符 1 问；合并模式下该目标为块内全部 GA 的合计
    //（一次调用覆盖，省去逐 GA 重复的全文评估）
    const gas = (chunk.gas || []).length
      ? chunk.gas.map((g) => ({ ...g, track: g.track || trackOf(g.name) }))
      : [{ name: "general", prompt: "", fallback: true, track: "non-math" }];
    const totalWant = Math.max(1, Math.round(body.length / genLength)); // 余数四舍五入（每块至少 1 问）
    const chunkQuestions = [];
    const chunkTok = newTokenStats(); // 本块归属的调用统计（生成/追问/重合度），写入 tokensByChunk 供浏览页按块展示
    let usedMerged = false; // 合并调用是否成功解析（成功则跳过逐 GA 回退）

    /** 证据绑定（共享）：模型证据验证 → 自动回定位 → 都失败返回 null（证据不足不生成） */
    const bindEvidence = (it) => {
      if (it.provided && it.evidence && verifyEvidence(it.evidence, content)) return { quote: it.evidence, auto: false };
      const auto = autoEvidence(it.question, body);
      if (auto) return { quote: auto, auto: true };
      return null;
    };

    // ---- turn-1 问题生成 ----
    if (mergedMode && gas.length > 1) {
      // 合并生成：整块一次调用，输出按 ga 分组；解析失败自动回退逐 GA
      const gaNames = gas.map((g) => g.name);
      const prompt = buildMergedQuestionPrompt({
        lang,
        gas,
        content: body,
        want: totalWant,
        contextPreamble: preamble,
        roleGuide,
        textLength: body.length,
      });
      let mergedOk = false;
      let dropped = 0;
      let seq = 0;
      let mergedUsage = null; // 成功那次调用的 usage（分摊到本调用产出的问题上）
      const beforeMerged = chunkQuestions.length;
      for (let attempt = 1; attempt <= 2 && !mergedOk; attempt++) {
        try {
          const out = await chatCompletion({ ...qModel, maxTokens: callMaxTokens(totalWant) }, prompt, {
            timeoutMs: 600000,
            signal,
            tokens,
            stage: `问题生成(合并:${gaNames.join("+")})`,
            onUsage: (u, fr) => {
              mergedUsage = u;
              recordUsage(chunkTok, `问题生成(合并:${gaNames.join("+")})`, u, fr);
            },
          });
          const parsed = extractJson(out);
          if (Array.isArray(parsed)) {
            const valid = new Set(gaNames.map((n) => n.toLowerCase()));
            const genItems = parseGenItems(parsed)
              .map((it) => ({ ...it, ga: String(it.ga || "").trim() }))
              .filter((it) => {
                if (!valid.has(it.ga.toLowerCase())) {
                  log(`  块 ${i + 1} 1 问 GA 标注无效（${it.ga || "空"}），丢弃`);
                  return false;
                }
                return true;
              })
              .slice(0, totalWant); // 模型超发时强制截断到配额（提示词严格配额 + 管道兜底）
            for (const it of genItems) {
              const pairDef = gas.find((g) => g.name.toLowerCase() === it.ga.toLowerCase()) || gas[0];
              const ev = bindEvidence(it);
              if (!ev) {
                dropped++;
                continue;
              }
              seq++;
              chunkQuestions.push({
                question: it.question,
                label: "",
                gaPair: pairDef.name,
                track: pairDef.track || "non-math",
                turn: 1,
                tempId: `t${chunk.index}-${pairDef.name}-${seq}`,
                parentTemp: null,
                chunkIndex: chunk.index,
                chunkName,
                chunkContent: content,
                evidence: { id: `e${chunk.index}-${pairDef.name}-${seq}`, quote: ev.quote, auto: ev.auto },
              });
            }
            mergedOk = true;
            usedMerged = true;
          }
        } catch (e) {
          if (stop.stopped) {
            log(`  块 ${i + 1} 已停止（合并生成）`);
            break;
          }
          if (attempt === 2) log(`  块 ${i + 1} 合并生成失败，回退逐 GA：${e.message}`);
          else await sleep(3000);
        }
      }
      if (dropped) log(`  块 ${i + 1} 合并生成：证据不足丢弃 ${dropped} 问`);
      if (mergedOk) {
        assignQuestionShares(mergedUsage, chunkQuestions.slice(beforeMerged));
        log(`  块 ${i + 1}/${chunks.length}（${chunk.role}）合并生成：${body.length} 字符 × ${gaNames.length} GA → ${chunkQuestions.length} 问（配额 ${totalWant}）`);
      } else if (stop.stopped) {
        break;
      }
    }
    if (!usedMerged && !stop.stopped) {
      // 逐 GA 模式（合并禁用或合并失败回退）：每 GA 一次调用
      for (const pair of gas) {
        if (stop.stopped) break;
        // 逐 GA 目标以 totalWant 为总预算均摊（合计 ≈ totalWant，不再每 GA 独享整块密度）
        const perPair = Math.max(1, Math.round(totalWant / gas.length));
        const prompt = buildQuestionPrompt({ tpl, lang, pair, content: body, want: perPair, contextPreamble: preamble, roleGuide });
        let genItems = null;
        let pairUsage = null; // 成功那次调用的 usage（分摊到本 GA 调用产出的问题上）
        const beforePair = chunkQuestions.length;
        for (let attempt = 1; attempt <= 2 && !genItems; attempt++) {
          try {
            const out = await chatCompletion({ ...qModel, maxTokens: callMaxTokens(perPair) }, prompt, {
              timeoutMs: 600000,
              signal,
              tokens,
              stage: `问题生成(${pair.name})`,
              onUsage: (u, fr) => {
                pairUsage = u;
                recordUsage(chunkTok, `问题生成(${pair.name})`, u, fr);
              },
            });
            const parsed = extractJson(out);
            if (Array.isArray(parsed)) genItems = parseGenItems(parsed);
          } catch (e) {
            if (stop.stopped) {
              log(`  块 ${i + 1} [${pair.name}] 已停止`);
              break;
            }
            if (attempt === 2) log(`  块 ${i + 1} [${pair.name}] 问题生成失败：${e.message}`);
            else await sleep(3000);
          }
        }
        assignQuestionShares(pairUsage, chunkQuestions.slice(beforePair));
        if (!genItems) chunkGenFailed = true;
        if (stop.stopped) break;
        const got = (genItems || []).slice(0, perPair); // 模型超发时强制截断到配额
        let noEvidence = 0;
        let seq = 0;
        for (const it of got) {
          const ev = bindEvidence(it);
          if (!ev) {
            noEvidence++;
            continue;
          }
          seq++;
          chunkQuestions.push({
            question: it.question,
            label: "",
            gaPair: pair.name,
            track: pair.track || "non-math",
            turn: 1,
            tempId: `t${chunk.index}-${pair.name}-${seq}`,
            parentTemp: null,
            chunkIndex: chunk.index,
            chunkName,
            chunkContent: content,
            evidence: { id: `e${chunk.index}-${pair.name}-${seq}`, quote: ev.quote, auto: ev.auto },
          });
        }
        if (noEvidence) log(`  块 ${i + 1} [${pair.name}] 证据不足丢弃 ${noEvidence} 问`);
        log(`  块 ${i + 1}/${chunks.length} [${pair.name}]（${chunk.role}）：${body.length} 字符 → ${got.length - noEvidence}/${got.length} 问（配额 ${perPair}）${genItems ? "" : "（生成失败）"}`);
      }
    }

    // ---- 系列合并（问1）：证据相同的多个问题合并为一条支持追问的系列链 ----
    // 同一公式/同一陈述被不同 GA 各问一遍时（formula 问是什么 → derive 问怎么来 →
    // assumption 问依赖什么前提），天然构成连贯的多轮对话，无需再人为造追问。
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
      const RANK = { fact: 0, definition: 0, formula: 1, method: 1, gap: 1, relation: 2, derive: 3, assumption: 3, critique: 3, limit: 4, synthesize: 4 };
      for (const members of groups.values()) {
        if (members.length < 2) continue;
        members.sort((a, b) => (RANK[a.gaPair] ?? 2) - (RANK[b.gaPair] ?? 2));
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
      if (seriesCount) log(`  块 ${i + 1} 系列合并：${seriesCount} 条系列（同证据问题按深入顺序串链）`);
    }

    // ---- 多轮追问（multiTurn，选链 + 轮次判定）：仅数学轨问题、或证据句实际调用了
    // 文献引用的问题成链；已成系列的问题不重复追问；追问按轮次循环生成
    //（round 1 = premise/whatif…，round r = 对上一轮追问再追问，轮数由 multiTurn.maxRounds 判定）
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
          const beforeFu = chunkQuestions.length;
          try {
            const fuOut = await chatCompletion(
              qModel,
              fillTemplate(FOLLOWUP_PROMPT, { questions: JSON.stringify(firstRound, null, 1) }),
              {
                timeoutMs: 600000,
                signal,
                tokens,
                stage: `追问(${gaName})第${round}轮`,
                maxTokens: callMaxTokens(tips.length),
                onUsage: (u, fr) => {
                  fuUsage = u;
                  recordUsage(chunkTok, `追问(${gaName})第${round}轮`, u, fr);
                },
              }
            );
            const fuParsed = extractJson(fuOut);
            let fuSeq = 0;
            let fuDropped = 0;
            if (Array.isArray(fuParsed)) {
              for (const it of parseGenItems(fuParsed)) {
                const meta = firstRound[it.index - 1] || null;
                const parent = meta ? tips[meta.index - 1] : null;
                if (!parent) {
                  fuDropped++;
                  continue;
                }
                const ev = bindEvidence(it);
                if (!ev) {
                  fuDropped++;
                  continue;
                }
                fuSeq++;
                chunkQuestions.push({
                  question: it.question,
                  label: "",
                  gaPair: parent.gaPair,
                  track: parent.track || "non-math",
                  turn: round + 1,
                  followKind: meta.angle,
                  tempId: `t${chunk.index}-${gaName}-r${round}-f${fuSeq}`,
                  parentTemp: parent.tempId,
                  chunkIndex: chunk.index,
                  chunkName,
                  chunkContent: content,
                  evidence: { id: `e${chunk.index}-${gaName}-r${round}-f${fuSeq}`, quote: ev.quote, auto: ev.auto },
                });
              }
              log(`  块 ${i + 1} [${gaName}] 第 ${round} 轮追问：+${fuSeq} 条${fuDropped ? `（证据不足丢弃 ${fuDropped}）` : ""}`);
            }
          } catch (e) {
            if (!stop.stopped) log(`  块 ${i + 1} [${gaName}] 追问生成失败（保留首轮问题）：${e.message}`);
            break;
          }
          assignQuestionShares(fuUsage, chunkQuestions.slice(beforeFu));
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
    // 本块问题生成完立即自查（本地模型，跨 GA pair 看方向重合）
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
    } else if (partFile && chunkGenFailed && chunkQuestions.length) {
      log(`  块 ${i + 1} 存在生成失败调用，本块 ${chunkQuestions.length} 问不写入分块缓存（重跑时将重试整块）`);
    }
    items.push(...chunkQuestions);
  }
  if (!force) log(`分块生成汇总：本次新生成 ${freshChunks} 块，复用缓存 ${resumedChunks} 块（${path.basename(partsDir)}/，全部合并成功后自动清理）`);
  const questions = items;
  stats.questions = questions.length;
  if (questions.length === 0) {
    if (stop.stopped) {
      cleanPartial();
      throw new Error("已停止：本次运行已取消，未完成产物已清理");
    }
    throw new Error("未生成任何问题（检查上游 -chunks.jsonl 与模型服务/ questionGenerationLength 设置）");
  }
  log(`共 ${questions.length} 个问题进入检查阶段`);

  // 1.5 问题格式自查（LLM 轮次）：规则式自查（1 中已跑）只覆盖已知模式（in the passage 等），
  // 本轮由 judge 按核心原则判定——问题能否脱离来源文本独立成立，兜底未来未知表达。
  const fmtLlmWanted = settings.pipeline.formatCheck?.enabled !== false;
  const fmtLlmModel = models[settings.pipeline.formatCheck?.modelKey || "judge"] || judgeModel;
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

  // 2.4 跨块重合度自查（qOverlap 全局轮次）：全部块生成合并后，对所有问题统一再查一遍
  // 跨块方向重合（块内轮次只看同块问题，挡不住不同块生成雷同问题）。分批调用本地模型。
  const overlapGlobalOn = overlapEnabled && settings.pipeline.qOverlap.global !== false;
  if (overlapGlobalOn && questions.length >= 2) {
    const gBatchSize = Math.max(2, Math.min(200, Number(settings.pipeline.qOverlap.globalBatchSize) || 30));
    let checked = 0;
    let flagged = 0;
    for (const batch of batchesOf(questions, gBatchSize)) {
      if (stop.stopped) break;
      const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, ga: q.gaPair || "general", track: q.track === "math" ? "math" : "non-math", chunk: q.chunkIndex }));
      try {
        const out = await chatCompletion(
          overlapModel,
          fillTemplate(OVERLAP_GLOBAL_PROMPT, { questions: JSON.stringify(payload, null, 1), threshold: overlapThreshold }),
          { timeoutMs: 300000, signal, tokens, stage: "重合度自查(跨块)" }
        );
        const verdicts = extractJson(out);
        if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
        batch.forEach((q, i) => {
          const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
          if (!v) {
            q.qOverlapGlobal = null;
            return;
          }
          const overlap = Math.max(0, Math.min(100, Number(v.overlap) || 0));
          const dupEntry = Number.isInteger(v.dupOf) && v.dupOf >= 1 && v.dupOf <= batch.length ? batch[v.dupOf - 1] : null;
          const crossChunk = dupEntry && dupEntry.chunkIndex !== q.chunkIndex;
          const keep = !(v.keep === false && crossChunk) || overlap < overlapThreshold;
          q.qOverlapGlobal = {
            overlap,
            dupOf: dupEntry && !keep ? dupEntry.tempId || dupEntry.id || null : null,
            dupOfChunk: dupEntry && !keep ? dupEntry.chunkIndex : null,
            keep,
            reason: String(v.reason || "").slice(0, 200),
          };
          if (!keep) flagged++;
        });
        checked += batch.length;
      } catch (e) {
        if (!stop.stopped) log(`  跨块重合度批次失败（保留全部问题）：${e.message}`);
      }
    }
    log(`跨块重合度自查：${checked} 问已查，${flagged} 个与他块问题方向重合过高（批 ${gBatchSize}）`);
  }

  // 2.5 汇总剔除标记（格式规则 > 格式LLM > 块内重合度 > 跨块重合度 > Q 检查；被剔除的问题保留在 q-all.jsonl 与浏览中标红）
  for (const q of questions) {
    if (q.formatCheck && q.formatCheck.ok === false) {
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
    if (tokens.truncatedCalls) log(`  ⚠ ${tokens.truncatedCalls} 次调用输出被 maxTokens 截断——调高 primary 的 maxTokens（建议 ≥4096）或调大 questionGenerationLength 分批`);
  }

  // 3. 抽样对比检查：judge 模型对抽中块独立生成参考问题，与本地问题对比打分
  let sampleSummary = null;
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
        // a) judge 对同一片段独立生成参考问题（通用角度，数量对齐本地问题数）
        const refPrompt = buildQuestionPrompt({ tpl, lang, pair: { name: "general", prompt: "", fallback: true }, content, want: localQs.length });
        const refOut = await chatCompletion(sampleModel, refPrompt, { timeoutMs: 600000, signal, tokens, stage: `抽样参考(块${idx})`, onUsage: sUsage(`抽样参考(块${idx})`) });
        const refParsed = extractJson(refOut);
        const reference = Array.isArray(refParsed) ? refParsed.map((q) => String(q).trim()).filter(Boolean) : [];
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
  const rows = questions.map((q, i) => toQuestionRow(q, i, stem));
  // followTo 由临时 id 解析为最终问题 id（父问题在 -q-all 中即使被剔除也可定位）
  const idByTemp = new Map(rows.map((r) => [r.tempId, r.id]).filter(([k]) => k));
  for (const r of rows) {
    if (r.followTo) r.followTo = idByTemp.get(r.followTo) || null;
    delete r.tempId;
  }
  const keptRows = rows.filter((r) => !r.excluded);
  const fullStats = buildStats({ questions: rows, gaPairNames: allGas, sampleSummary });
  fullStats.tokens = { ...tokens, byStage: { ...tokens.byStage }, byChunk: tokensByChunk };
  const writeJsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  writeJsonl(paths.qAll, rows); // 全部（含剔除，浏览/审阅用）
  writeJsonl(paths.q, keptRows); // q-a 契约：仅保留的问题

  // 参考文献快照转发：md-chunks 的 -refs.json（与原文解耦，q-a 注入引用附表用）
  const upstreamRefsPath = path.join(path.dirname(chunksPath), stem + "-refs.json");
  if (fs.existsSync(upstreamRefsPath)) {
    fs.copyFileSync(upstreamRefsPath, paths.refs);
  }

  fs.writeFileSync(paths.stats, JSON.stringify({ stem, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");

  // 4.5 离线审阅文件（剔除问题 ❌ 标注 + 统计表；分块内容读自上游 chunks.jsonl）
  writeReviewFile(paths, {
    stem,
    inputPath: chunksPath,
    chunks,
    questions: rows,
    gaPairs: allGas,
    stats: fullStats,
  });

  const byGa = {};
  for (const r of keptRows) byGa[r.gaPair] = (byGa[r.gaPair] || 0) + 1;
  fs.writeFileSync(
    paths.meta,
    JSON.stringify(
      {
        tool: "chunks-q",
        version: 1,
        stem,
        input: chunksPath,
        outDir,
        createdAt: nowIso(),
        durationSec: Math.round((Date.now() - started) / 1000),
        language: lang,
        flow: "factual",
        flowSource: flowInfo.source,
        partial: stats.partial,
        models: {
          question: qModel.modelName,
          overlap: settings.pipeline.qOverlap.enabled ? overlapModel && overlapModel.modelName : null,
          judge: settings.pipeline.questionCheck.enabled ? judgeModel && judgeModel.modelName : null,
          sample: settings.pipeline.sampleCheck.enabled ? sampleModel && sampleModel.modelName : null,
        },
        promptMd5: md5(tpl),
        taskConfig: settings.taskConfig,
        tokens: fullStats.tokens,
        docProfile: profile,
        logicTree: upstreamLogicTree,
        gaLibrary: upstreamGaLibrary || (settings.gaPairs || []).map((p) => ({ name: p.name, prompt: p.prompt || "", enabled: p.enabled !== false })),
        refCount: (meta && meta.refCount) ?? null,
        counts: { ...stats, byGa },
        gaUsed: allGas,
        files: {
          questions: path.basename(paths.q),
          questionsAll: path.basename(paths.qAll),
          refs: path.basename(paths.refs),
          review: path.basename(paths.review),
          stats: path.basename(paths.stats),
        },
      },
      null,
      2
    ),
    "utf8"
  );
  log(
    `已写出：${path.basename(paths.q)}（保留 ${keptRows.length}/${rows.length} 问）、${path.basename(paths.qAll)}、${path.basename(paths.stats)}、${path.basename(paths.review)} → ${outDir}`
  );
  if (keptRows.length === 0) {
    throw new Error("所有问题都被检查剔除（可调低 Q 检查阈值/重合度阈值，或关闭对应阶段）；完整结果见 -q-all.jsonl 与 -q-stats.json");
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

  return { ok: true, stem, paths, stats: { ...stats, byGa, fullStats }, logicTree: upstreamLogicTree };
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
  assignChunkGas,
  questionTemplateFor,
  loadQuestionRows,
  chainEligible,
  resolveGaPairs,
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
  writePartRows,
  loadPartRows,
};
