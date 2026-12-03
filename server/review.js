"use strict";

/**
 * chunks-q 产物与浏览辅助：
 * - loadChunksFile / loadQuestionsFile   读取上游 -chunks.jsonl 与问题 jsonl
 * - groupQuestionsByChunk               问题按块归组（chunkIndex 优先，chunkContent 兜底兼容旧产物）
 * - <stem>-q-review.md                  分块 + 问题离线审阅文件（统计表 + 前提 + 问题 + ❌）
 * - statsMarkdown                       统计表 markdown（buildStats 输出）
 */

const fs = require("fs");
const path = require("path");
const { ROLE_LABELS_EN } = require("./ga");
const { compactSections } = require("./util");

/** 读取 -chunks.jsonl（上游 md-chunks 产物）；损坏或为空时返回 null */
function loadChunksFile(file) {
  try {
    const rows = fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    if (Array.isArray(rows) && rows.length && rows.every((r) => r && typeof r.content === "string")) return rows;
  } catch {
    /* 不存在或损坏 */
  }
  return null;
}

/** 读取 -q.jsonl / -q-all.jsonl（问题列表）；不存在时返回 [] */
function loadQuestionsFile(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/**
 * 问题按块归组：优先 chunkIndex；旧产物无 chunkIndex 时按 chunkContent 精确匹配。
 * @returns {{byChunk: Map<number, Object[]>, orphans: Object[]}}
 */
function groupQuestionsByChunk(chunks, questions) {
  const byChunk = new Map(chunks.map((c) => [c.index, []]));
  const byContent = new Map(chunks.map((c) => [c.content, c.index]));
  const orphans = [];
  for (const q of questions || []) {
    let idx = Number.isInteger(q.chunkIndex) && byChunk.has(q.chunkIndex) ? q.chunkIndex : null;
    if (idx === null && typeof q.chunkContent === "string" && byContent.has(q.chunkContent)) {
      idx = byContent.get(q.chunkContent);
    }
    if (idx === null) orphans.push(q);
    else byChunk.get(idx).push(q);
  }
  return { byChunk, orphans };
}

/** md 表格单元格转义（竖线与换行） */
function mdCell(s) {
  return String(s == null ? "" : s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/** 选代码围栏：比内容中最长的反引号串更长，保证 md 内容原样包裹 */
function fenceFor(content) {
  const runs = String(content || "").match(/`{3,}/g) || [];
  const longest = runs.reduce((m, s) => Math.max(m, s.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

function qcheckChip(q) {
  const c = q && q.qCheck;
  if (!c || (!c.score && c.reason === "")) return "not checked";
  return `score ${c.score}${c.keep === false ? " ✗" : " ✓"}${c.reason ? ` (${c.reason})` : ""}`;
}

function overlapChip(q) {
  const o = q && q.qOverlap;
  if (!o) return "";
  return ` · overlap ${o.overlap}%${o.keep === false ? " ✗" : ""}${o.reason ? ` (${o.reason})` : ""}`;
}
/** 跨块重合度 chip（全局轮次，dupOfChunk 给出雷同问题来源块） */
function overlapGlobalChip(q) {
  const o = q && q.qOverlapGlobal;
  if (!o) return "";
  return ` · cross-chunk overlap ${o.overlap}%${o.keep === false ? " ✗" : ""}${o.dupOfChunk != null ? ` (dup of chunk ${o.dupOfChunk})` : ""}${o.reason ? ` (${o.reason})` : ""}`;
}

function sampleChip(q) {
  const s = q && q.sampleCheck;
  if (!s) return "";
  return ` · sample ${s.score}/5${s.covered === true ? " covered" : s.covered === false ? " not covered" : ""}${s.reason ? ` (${s.reason})` : ""}`;
}

/** 统计表 markdown；stats 为 buildStats 输出 */
function statsMarkdown(stats) {
  if (!stats) return "";
  const lines = [];
  lines.push(`## Statistics`);
  lines.push("");
  lines.push(`- ${stats.generated} questions generated → ${stats.kept} kept (${stats.excluded} excluded: ${stats.excludedByFormat || 0} by format (rule), ${stats.excludedByFormatLlm || 0} by format (LLM), ${stats.excludedByOverlap} by overlap, ${stats.excludedByOverlapGlobal || 0} by cross-chunk overlap, ${stats.excludedByQCheck} by Q-check)`);
  if (stats.overlapChecked) lines.push(`- Overlap self-check: ${stats.overlapChecked} questions checked, ${stats.overlapFlagged} flagged as overly overlapping`);
  const sc = stats.sampleCheck;
  if (sc && sc.perChunk && sc.perChunk.length) {
    lines.push(`- Sample comparison (${sc.model}): sampled ${sc.sampledChunks}/${sc.totalChunks} chunks, ${sc.questionsScored} questions scored, mean ${sc.meanScore}/5, reference coverage ${sc.coverageRate}%`);
    lines.push("");
    lines.push(`| Chunk | Local questions | Reference questions | Mean score | Coverage |`);
    lines.push(`|---|---|---|---|---|`);
    for (const c of sc.perChunk) {
      lines.push(`| Chunk ${c.chunkIndex} | ${c.localCount} | ${c.referenceCount ?? "-"} | ${c.meanScore ?? "-"} | ${c.coverageRate === null || c.coverageRate === undefined ? "-" : c.coverageRate + "%"} |`);
    }
  }
  const gaNames = Object.keys(stats.byGa || {});
  if (gaNames.length) {
    lines.push("");
    lines.push(`| Perspective (GA) | Generated | Kept | Excluded | Overlap flagged | Sample mean |`);
    lines.push(`|---|---|---|---|---|---|`);
    for (const [name, g] of Object.entries(stats.byGa)) {
      lines.push(`| ${name} | ${g.generated} | ${g.kept} | ${g.excluded} | ${g.overlapFlagged} | ${g.sampleAvg ?? "-"} |`);
    }
  }
  if (stats.byComplexity) {
    lines.push("");
    lines.push("| Complexity | Generated | Kept | Excluded |");
    lines.push("|---|---|---|---|");
    for (const [name, g] of Object.entries(stats.byComplexity)) lines.push(`| ${name} | ${g.generated} | ${g.kept} | ${g.excluded} |`);
  }
  if (stats.manualReview && (stats.manualReview.accepted || stats.manualReview.rejected || stats.manualReview.edited)) {
    lines.push("");
    lines.push(`- Manual review: ${stats.manualReview.accepted} accepted, ${stats.manualReview.rejected} rejected, ${stats.manualReview.edited} edited, ${stats.manualReview.pending} pending`);
  }
  const tok = stats.tokens;
  if (tok) {
    const n = (v) => Number(v || 0).toLocaleString("en-US");
    lines.push("");
    lines.push("### Token usage");
    lines.push("");
    lines.push(`- Total: ${n(tok.calls)} calls · prompt ${n(tok.promptTokens)} + completion ${n(tok.completionTokens)} = **${n(tok.totalTokens)} tokens**${tok.missingUsage ? ` · ${tok.missingUsage} calls missing usage` : ""}`);
    const stages = Object.entries(tok.byStage || {});
    if (stages.length) {
      lines.push("");
      lines.push("| Stage | Calls | Prompt | Completion | Total |");
      lines.push("|---|---:|---:|---:|---:|");
      for (const [name, v] of stages) lines.push(`| ${name} | ${n(v.calls)} | ${n(v.promptTokens)} | ${n(v.completionTokens)} | ${n(v.totalTokens)} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

/** 前提包 section（审阅文件用） */
function premiseSection(c, headingLevel = "###") {
  if (!c.premise) return "";
  const fence = fenceFor(c.premise);
  return [
    "",
    `${headingLevel} Premises quoted from earlier chunks (${(c.premiseRefs || []).length})`,
    "",
    fence,
    c.premise,
    fence,
    "",
  ].join("\n");
}

/** 块标题行（紧凑英文 + 角色/知识点/跳过标记） */
function chunkHeadingLine(c, extra = "") {
  const roleMark = c.role && c.role !== "other" ? ` · ${ROLE_LABELS_EN[c.role] || c.role}` : "";
  const kpMark = c.knowledgePoints != null ? ` · knowledge points: ${c.knowledgePoints}` : "";
  const skipMark = c.skipGen ? " · ⏭ skip question generation" : "";
  return `Chunk ${c.index} - ${compactSections(c)}${roleMark}${kpMark}${skipMark}${extra}`;
}

/**
 * 离线审阅 md：每块的逐阶段判断（Stage 1 知识清单 / Stage 2 视角规划）+ 内容 + 问题列表
 * （标注主视角/知识目标/审阅状态与各项检查结果）。
 * 被剔除的问题保留显示并加 ❌ 标注（网页端对应标红）；开头附统计表。
 * @param {Object} p
 * @param {Array} p.chunks  上游 -chunks.jsonl 的行
 * @param {Array} p.questions 全部问题行（含 excluded=true 的；toQuestionRow 结构）
 * @param {Object} [p.stats] buildStats 输出（统计表）
 * @param {Array} [p.knowledgeRows] Stage 1/2 逐块产物（-q-knowledge.jsonl 行），供逐阶段审阅
 */
function reviewMarkdown({ stem, inputPath, chunks, questions, gaPairs, stats, knowledgeRows }) {
  const { byChunk, orphans } = groupQuestionsByChunk(chunks, questions);
  const gaList = (gaPairs || []).filter(Boolean);
  const keptCount = questions.filter((q) => !q.excluded).length;
  const knowledgeByChunk = new Map((knowledgeRows || []).map((k) => [k.chunkIndex, k]));
  const lines = [];
  lines.push(`# chunks-q Review: ${stem}`);
  lines.push("");
  lines.push(`- Source chunks: ${inputPath || "(unknown)"}`);
  lines.push(`- ${chunks.length} chunks · ${questions.length} questions (${keptCount} kept, ${questions.length - keptCount} excluded)${gaList.length ? ` · GA pairs: ${gaList.join(", ")}` : ""}`);
  lines.push(`- Generated by chunks-q for offline review; questions marked with ❌ failed checks (excluded, not written to -q.jsonl).`);
  lines.push("");
  const statsMd = statsMarkdown(stats);
  if (statsMd) {
    lines.push(statsMd);
    lines.push("---");
    lines.push("");
  }
  lines.push("## Table of Contents");
  chunks.forEach((c) => {
    const qs = byChunk.get(c.index) || [];
    const kept = qs.filter((q) => !q.excluded).length;
    const kRow = knowledgeByChunk.get(c.index);
    const cs = kRow && kRow.plan && kRow.plan.candidateStatistics;
    const kpNote = kRow ? ` · ${kRow.points.length} knowledge points (quota ${kRow.quota})${cs ? ` · pairs ${cs.pairCandidates}, edges ${cs.validatedEdges}, groups ${cs.multiGroupCandidates}` : ""}` : "";
    lines.push(`- Chunk ${c.index} - ${compactSections(c)} (kept ${kept}/${qs.length} questions)${kpNote}`);
  });
  if (orphans.length) lines.push(`- (${orphans.length} question(s) could not be matched to a chunk; listed at the end)`);
  lines.push("");
  for (const c of chunks) {
    const qs = byChunk.get(c.index) || [];
    const kept = qs.filter((q) => !q.excluded).length;
    lines.push("---");
    lines.push("");
    lines.push(`<a id="chunk-${c.index}"></a>`);
    const kRow = knowledgeByChunk.get(c.index);
    const kpCount = kRow ? kRow.points.length : null;
    lines.push(`## ${chunkHeadingLine(c, ` · kept ${kept}/${qs.length} questions`)}`);
    lines.push(premiseSection(c));
    // ---- Stage 1 判断：知识清单 ----
    if (kRow) {
      lines.push("");
      lines.push(`### Stage 1 - Scientific Knowledge Inventory (${kRow.points.length} points, quota ${kRow.quota})`);
      lines.push("");
      const ov = kRow.overview || {};
      if (ov.mainPurpose || ov.scope) {
        lines.push(`- Purpose: ${ov.mainPurpose || "—"}`);
        lines.push(`- Scope: ${ov.scope || "—"}`);
        if ((ov.mainTopics || []).length) lines.push(`- Topics: ${ov.mainTopics.join("; ")}`);
        lines.push("");
      }
      lines.push("| ID | Proposition | Type | Significance | Generalizability | Quantitative | Independent |");
      lines.push("|---|---|---|---|---|---|---|");
      for (const kp of kRow.points || []) {
        lines.push(`| ${kp.id} | ${mdCell(kp.proposition).slice(0, 220)} | ${kp.knowledgeType} | ${kp.scientificSignificance} | ${kp.generalizability} | ${kp.quantitativeStatus} | ${kp.independentValue ? "yes" : "no"} |`);
      }
      if ((kRow.relations || []).length) {
        lines.push("");
        for (const r of kRow.relations) lines.push(`- Relation: ${r.source} → ${r.target} — ${mdCell(r.relationship)}`);
      }
      // ---- Stage 2 判断：视角规划 ----
      lines.push("");
      const plan = kRow.plan || {};
      const cs = plan.candidateStatistics || {};
      lines.push(`### Step 2-6 - Complexity Relationship Plan`);
      lines.push("");
      lines.push(`- Individual eligible: ${cs.eligibleIndividualTargets ?? "—"} · relationship nodes: ${cs.relationshipNodes ?? "—"} · excluded: ${(plan.individualAssessments || []).filter((a) => a.relationshipRole === "exclude").length}`);
      lines.push(`- Candidate pairs: ${cs.pairCandidates ?? 0} / budget ${cs.pairCandidateBudget ?? "—"} · LLM accepted: ${cs.llmAcceptedPairs ?? 0} · selected for graph: ${cs.selectedPairs ?? 0} / ${cs.selectedPairBudget ?? "—"} · validated edges: ${cs.validatedEdges ?? 0} · approved Level 2 plans: ${(plan.pairwiseRelations || []).filter((v) => v.pairwiseQuestionWorthy).length}`);
      lines.push(`- Multi groups: ${cs.multiGroupCandidates ?? 0} · approved Level 3 plans: ${cs.approvedGroups ?? 0}`);
      lines.push("");
      lines.push("| Target | Individual eligible | Value | Relationship role |");
      lines.push("|---|---|---|---|");
      for (const a of plan.individualAssessments || []) {
        lines.push(`| ${a.targetId} | ${a.individualQuestionEligible ? "yes" : "no"} | ${a.individualQuestionValue} | ${a.relationshipRole} |`);
      }
      if ((plan.pairwiseRelations || []).length) {
        lines.push("");
        lines.push("| Candidate | Relation exists | Graph eligible | Pairwise question | Type |");
        lines.push("|---|---|---|---|---|");
        for (const v of plan.pairwiseRelations) lines.push(`| ${v.candidateId} | ${v.relationExists ? "yes" : "no"} | ${v.graphEligible ? "yes" : "no"} | ${v.pairwiseQuestionWorthy ? "yes" : "no"} | ${v.relationType || "—"} |`);
      }
      if ((plan.integratedGroups || []).length) {
        lines.push("");
        lines.push("| Group | Approved | Targets | Structure |");
        lines.push("|---|---|---|---|");
        for (const g of plan.integratedGroups) lines.push(`| ${g.groupId} | ${g.approved ? "yes" : "no"} | ${(g.approvedTargets || []).join(", ") || "—"} | ${g.integrationStructure || "—"} |`);
      }
      if (!plan.individualAssessments) {
        for (const e of kRow.excludedTargets || []) lines.push(`- Excluded: ${e.knowledgeTarget} — ${mdCell(e.reason)}`);
      }
      lines.push("");
    }
    lines.push("");
    lines.push("### Chunk content");
    lines.push("");
    const fence = fenceFor(c.content);
    lines.push(fence + "markdown");
    lines.push(c.content);
    lines.push(fence);
    lines.push("");
    lines.push(`### Questions (kept ${kept} / ${qs.length} total)`);
    lines.push("");
    if (!qs.length) lines.push("(no questions generated for this chunk)");
    qs.forEach((q, i) => {
      const mark = q.excluded ? "❌ " : "";
      const ga = q.perspective || q.gaPair || "general";
      const cx = q.complexityLevel ? `L${q.complexityLevel} ${q.complexityType || ""}` : ga;
      const targets = Array.isArray(q.knowledgeTargets) && q.knowledgeTargets.length ? ` **[targets: ${q.knowledgeTargets.join(", ")}]**` : "";
      const reviewMark = q.manualReview === "accepted" ? " ✅ accepted" : q.manualReview === "rejected" ? " 🚫 rejected (manual)" : q.manualReview === "edited" ? " ✏️ edited" : "";
      lines.push(`${i + 1}. ${mark}**[${cx}]**${targets}${reviewMark} ${q.question}`);
      lines.push(`   - chunk: Chunk ${q.chunkIndex ?? c.index} · Q-check: ${qcheckChip(q)}${overlapChip(q)}${overlapGlobalChip(q)}${sampleChip(q)}${q.formatCheck && q.formatCheck.ok === false ? ` · format: ✗ ${(q.formatCheck.hits || []).join("; ")}` : ""}${q.formatLlm && q.formatLlm.keep === false ? ` · formatLLM: ✗ ${q.formatLlm.issue || ""}${q.formatLlm.reason ? ` (${q.formatLlm.reason})` : ""}` : ""}${q.excluded ? ` · excluded (${q.excludedBy === "format" ? "format (rule)" : q.excludedBy === "formatLlm" ? "format (LLM)" : q.excludedBy === "overlap" ? "overlap" : q.excludedBy === "overlapGlobal" ? "cross-chunk overlap" : q.excludedBy === "orphan" ? "orphan follow-up" : q.excludedBy === "manual" ? "manual review" : "Q-check"})` : ""}`);
    });
    lines.push("");
  }
  if (orphans.length) {
    lines.push("---");
    lines.push("");
    lines.push(`## Questions not matched to any chunk (${orphans.length})`);
    orphans.forEach((q, i) => lines.push(`${i + 1}. ${q.excluded ? "❌ " : ""}**[${q.complexityLevel ? `L${q.complexityLevel} ${q.complexityType || ""}` : q.gaPair || "general"}]** ${q.question} · ${qcheckChip(q)}`));
    lines.push("");
  }
  return lines.join("\n");
}

/** 写离线审阅文件 */
function writeReviewFile(paths, args) {
  fs.writeFileSync(paths.review, reviewMarkdown(args), "utf8");
}

/** 读取运行中分块缓存（<stem>-q-parts/chunk-*.jsonl）：
 *  返回 {rows, files}；每行带 fromParts 与 partFile 来源标记，损坏行跳过，目录不存在返回空。 */
function loadPartsQuestions(partsDir) {
  const rows = [];
  let files = 0;
  let list = [];
  try {
    list = fs.readdirSync(partsDir).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return { rows, files: 0 };
  }
  for (const name of list) {
    let text;
    try {
      text = fs.readFileSync(path.join(partsDir, name), "utf8");
    } catch {
      continue;
    }
    let fileRows = 0;
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      try {
        rows.push({ ...JSON.parse(t), fromParts: true, partFile: name });
        fileRows++;
      } catch {
        /* 单行损坏跳过 */
      }
    }
    if (fileRows) files++;
  }
  return { rows, files };
}

module.exports = {
  loadChunksFile,
  loadQuestionsFile,
  groupQuestionsByChunk,
  loadPartsQuestions,
  reviewMarkdown,
  statsMarkdown,
  premiseSection,
  writeReviewFile,
  fenceFor,
};
