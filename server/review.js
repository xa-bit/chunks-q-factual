"use strict";

/**
 * 产物与浏览辅助（下游问题生成版）：
 * - loadChunksFile / loadQuestionsFile          读取上游 -chunks.jsonl 与问题 jsonl
 * - <run>-q-review.md                            按 generationType 分节的离线审阅文件
 * - statsMarkdown                                统计表 markdown
 */

const fs = require("fs");
const path = require("path");

function loadChunksFile(file) {
  try {
    const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    if (Array.isArray(rows) && rows.length && rows.every((r) => r && typeof r.content === "string")) return rows;
  } catch { /* 不存在或损坏 */ }
  return null;
}

function loadQuestionsFile(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

function mdCell(s) {
  return String(s == null ? "" : s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function fenceFor(content) {
  const runs = String(content || "").match(/`{3,}/g) || [];
  const longest = runs.reduce((m, s) => Math.max(m, s.length), 0);
  return "`".repeat(Math.max(3, longest + 1));
}

function qcheckChip(q) {
  const c = q && q.qCheck;
  if (!c || (c.score === undefined && c.keep === undefined)) return "not checked";
  // 新版二元判定（keep/reason）；兼容旧产物 score 字段
  const verdict = c.keep === false ? "✗ 未通过" : "✓ 通过";
  const legacy = c.score != null ? ` (score ${c.score})` : "";
  return `${verdict}${legacy}${c.reason ? ` (${c.reason})` : ""}`;
}

function overlapChip(q) {
  const o = q && (q.qOverlapGlobal || q.qOverlap);
  if (!o) return "";
  return ` · overlap ${o.overlap}%${o.keep === false ? " ✗" : ""}${o.reason ? ` (${o.reason})` : ""}`;
}

function sampleChip(q) {
  const s = q && q.sampleCheck;
  if (!s) return "";
  return ` · sample ${s.score}/5`;
}

const TYPE_TITLES = {
  individual: "Individual questions (one upstream knowledge point each)",
  within_document_group: "Within-document group questions (upstream knowledge groups, single textbook)",
  cross_document_group: "Cross-document group questions (upstream knowledge groups, multiple textbooks)",
};

function statsMarkdown(stats) {
  if (!stats) return "";
  const lines = [];
  lines.push(`## Statistics`);
  lines.push("");
  lines.push(`- ${stats.generated} questions generated → ${stats.kept} kept (${stats.excluded} excluded: ${stats.excludedByFormat || 0} by format (rule), ${stats.excludedByFormatLlm || 0} by format (LLM), ${stats.excludedByQCheck || 0} by Q-check, ${stats.excludedByOverlapGlobal || 0} by overlap, ${stats.excludedByManual || 0} by manual review)`);
  if (stats.input) {
    lines.push(`- Inputs: ${stats.input.documents} document(s) · ${stats.input.chunks} chunks · ${stats.input.knowledgePoints} knowledge points · groups ${stats.input.groupsInput} (accepted ${stats.input.groupsAccepted}, rejected ${stats.input.groupsRejected}) · relations loaded ${stats.input.relationsLoaded}`);
  }
  if (stats.context && stats.context.failures) {
    lines.push(`- Context build failures: ${stats.context.failures} plan(s) not generated (incomplete/context_overflow, see plan file)`);
  }
  const bg = stats.byGenerationType || {};
  const typeRows = Object.entries(bg).filter(([, g]) => g.plans || g.generated);
  if (typeRows.length) {
    lines.push("");
    lines.push(`| Generation type | Plans | Generated | Kept | Excluded |`);
    lines.push(`|---|---:|---:|---:|---:|`);
    for (const [type, g] of typeRows) lines.push(`| ${type} | ${g.plans} | ${g.generated} | ${g.kept} | ${g.excluded} |`);
  }
  if (stats.documents && Object.keys(stats.documents).length) {
    lines.push("");
    lines.push(`| Document | Kept questions |`);
    lines.push(`|---|---:|`);
    for (const [d, c] of Object.entries(stats.documents)) lines.push(`| ${d} | ${c} |`);
  }
  if (stats.manualReview && (stats.manualReview.accepted || stats.manualReview.rejected || stats.manualReview.edited)) {
    lines.push("");
    lines.push(`- Manual review: ${stats.manualReview.accepted} accepted, ${stats.manualReview.rejected} rejected, ${stats.manualReview.edited} edited, ${stats.manualReview.pending} pending`);
  }
  lines.push("");
  return lines.join("\n");
}

function questionLines(q, i) {
  const lines = [];
  const mark = q.excluded ? "❌ " : "";
  const reviewMark = q.manualReview === "accepted" ? " ✅ accepted" : q.manualReview === "rejected" ? " 🚫 rejected (manual)" : q.manualReview === "edited" ? " ✏️ edited" : "";
  lines.push(`${i + 1}. ${mark}**${q.question}**${reviewMark}`);
  const meta = [];
  meta.push(`plan: ${q.planId || "—"}`);
  meta.push(`targets: ${(q.knowledgeTargets || []).join(", ") || "—"}`);
  if (q.groupId) meta.push(`group: ${q.groupId}${q.groupTitle ? `（${q.groupTitle}）` : ""}`);
  meta.push(`documents: ${(q.documentIds || []).join(", ") || "—"}`);
  meta.push(`chunks: ${(q.chunkRefs || []).map((c) => c.chunkId).join(", ") || "—"}`);
  if (q.evidence && q.evidence.quote) meta.push(`evidence: ${String(q.evidence.quote).slice(0, 80)}…`);
  if (q.tokens && Number.isFinite(q.tokens.totalTokens)) meta.push(`tokens: ${q.tokens.totalTokens}`);
  lines.push(`   - ${meta.join(" · ")}`);
  const checks = [`Q-check: ${qcheckChip(q)}${overlapChip(q)}${sampleChip(q)}`];
  if (q.formatCheck && q.formatCheck.ok === false) checks.push(`format: ✗ ${(q.formatCheck.hits || []).join("; ")}`);
  if (q.formatLlm && q.formatLlm.keep === false) checks.push(`formatLLM: ✗ ${q.formatLlm.issue || ""}${q.formatLlm.reason ? ` (${q.formatLlm.reason})` : ""}`);
  if (q.excluded) checks.push(`excluded (${q.excludedBy === "format" ? "format (rule)" : q.excludedBy === "formatLlm" ? "format (LLM)" : q.excludedBy === "qCheck" ? "Q-check" : q.excludedBy === "overlapGlobal" ? "overlap" : q.excludedBy === "manual" ? "manual review" : q.excludedBy || "unknown"})${q.exclusionReason ? `: ${q.exclusionReason}` : ""}`);
  lines.push(`   - ${checks.join(" · ")}`);
  return lines;
}

function mark2(q) {
  return (q.excluded ? "❌ " : "") + `[${q.generationType}]`;
}

function reviewMarkdown({ run, inputPaths, groupsPath, rows, stats, inputSet }) {
  const list = rows || [];
  const keptCount = list.filter((q) => !q.excluded).length;
  const lines = [];
  lines.push(`# chunks-q-factual Question Review: ${run}`);
  lines.push("");
  lines.push(`- Source chunks: ${(inputPaths || []).join(", ") || "(unknown)"}`);
  if (groupsPath) lines.push(`- Knowledge groups: ${groupsPath}`);
  lines.push(`- ${list.length} questions (${keptCount} kept, ${list.length - keptCount} excluded)`);
  if (inputSet && inputSet.counts) {
    const c = inputSet.counts;
    lines.push(`- Inputs: ${c.documents} document(s) · ${c.chunks} chunks · ${c.knowledgePoints} knowledge points · groups ${c.groupsInput} (accepted ${c.groupsAccepted}, rejected ${c.groupsRejected}) · knowledge points without source chunk: ${c.nodesWithoutChunk}`);
  }
  lines.push(`- Generated by chunks-q-factual for offline review; questions marked with ❌ failed checks (excluded, not written to the kept file).`);
  lines.push("");
  const statsMd = statsMarkdown(stats);
  if (statsMd) {
    lines.push(statsMd);
    lines.push("---");
    lines.push("");
  }
  for (const type of ["individual", "within_document_group", "cross_document_group"]) {
    const qs = list.filter((q) => q.generationType === type);
    if (!qs.length) continue;
    lines.push("---");
    lines.push("");
    lines.push(`## ${TYPE_TITLES[type] || type} (${qs.length})`);
    lines.push("");
    qs.forEach((q, i) => lines.push(...questionLines(q, i)));
    lines.push("");
    lines.push(`### Source contexts for the questions above`);
    qs.forEach((q, i) => {
      const scs = q.sourceContexts || [];
      if (!scs.length) return;
      lines.push("");
      lines.push(`#### ${i + 1}. ${mark2(q)} ${q.question.slice(0, 110)}`);
      for (const sc of scs) {
        const fence = fenceFor(sc.content);
        lines.push("");
        lines.push(`- ${sc.documentTitle || sc.documentId} (documentId: ${sc.documentId}) · chunk ${sc.chunkId} · ${(sc.chapterPath || []).join(" > ") || "(chapter unknown)"}${sc.truncated ? " · truncated" : ""}`);
        lines.push("");
        lines.push(fence + "markdown");
        lines.push(sc.content);
        lines.push(fence);
      }
    });
    lines.push("");
  }
  return lines.join("\n");
}

function writeReviewFile(paths, args) {
  fs.writeFileSync(paths.review, reviewMarkdown(args), "utf8");
}

function loadPartsQuestions(partsDir) {
  const rows = [];
  let files = 0;
  let list = [];
  try {
    list = fs.readdirSync(partsDir).filter((f) => f.endsWith(".json")).sort();
  } catch { return { rows, files: 0 }; }
  for (const name of list) {
    let text;
    try { text = fs.readFileSync(path.join(partsDir, name), "utf8"); } catch { continue; }
    try {
      const d = JSON.parse(text);
      if (d && d.status === "completed" && d.question) { rows.push({ ...d, fromParts: true, partFile: name }); files++; }
    } catch { /* 单文件损坏跳过 */ }
  }
  return { rows, files };
}

module.exports = { loadChunksFile, loadQuestionsFile, loadPartsQuestions, reviewMarkdown, statsMarkdown, writeReviewFile, fenceFor, mdCell };
