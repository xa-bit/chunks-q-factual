"use strict";

/**
 * 源-问题覆盖审计（确定性，零 LLM）：
 * 检查每个 chunk 的重要科学内容是否被知识点 / 数学目标 / 问题充分代表。
 * 只识别遗漏，不自动生成补充问题。输出 <run>-q-coverage.md。
 */

const fs = require("fs");
const path = require("path");

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();

/** 检测块内公式（$$ 块 + 行内 $…$） */
function detectFormulas(content) {
  const out = new Set();
  for (const m of content.matchAll(/\$\$[\s\S]+?\$\$/g)) out.add(norm(m[0]));
  for (const m of content.matchAll(/(^|[^$])\$([^$\n]{2,})\$(?![0-9$])/g)) out.add("$" + norm(m[2]) + "$");
  return [...out];
}

/**
 * @param {object} inputSet { chunks, mathTargetsByChunk, nodesByChunk, indexes }
 * @param {Array} rows 本次运行的全部问题行（含 excluded）
 * @returns {{markdown, stats}}
 */
function buildCoverageReport(inputSet, rows) {
  const chunkByKey = new Map((inputSet.chunks || []).map((c) => [`${c.documentId}::${c.chunkId}`, c]));
  const mathByChunk = inputSet.mathTargetsByChunk || new Map();
  const nodesByChunk = inputSet.nodesByChunk || new Map();
  // 问题按 chunk 聚合（保留 + 剔除分开统计；数学问按 aspect 细分）
  const qByChunk = new Map();
  for (const r of rows || []) {
    const ref = (r.chunkRefs && r.chunkRefs[0]) || {};
    const key = `${ref.documentId}::${ref.chunkId}`;
    if (!qByChunk.has(key)) qByChunk.set(key, []);
    qByChunk.get(key).push(r);
  }

  const stats = { chunks: 0, formulasDetected: 0, formulasCovered: 0, mathTargets: 0, mathTargetsNoQuestion: 0, aspectCounts: {}, omissionChunks: 0 };
  const lines = [];
  lines.push(`# Source-to-Question Coverage Audit`);
  lines.push("");
  lines.push(`生成时间：${new Date().toISOString()} · 审计范围：本次运行全部 chunks（确定性检查，零 LLM；只识别遗漏，不自动补问）`);
  lines.push("");

  for (const [key, chunk] of chunkByKey) {
    stats.chunks++;
    const mts = mathByChunk.get(chunk.chunkId) || [];
    stats.mathTargets += mts.length;
    const nodes = nodesByChunk.get(chunk.chunkId) || [];
    const qs = qByChunk.get(key) || [];
    const keptQs = qs.filter((r) => !r.excluded);
    const mathQs = keptQs.filter((r) => r.mathTargetId);
    for (const q of mathQs) stats.aspectCounts[q.aspect] = (stats.aspectCounts[q.aspect] || 0) + 1;
    // 数学目标是否有问题代表
    const qByMt = new Map();
    for (const q of mathQs) qByMt.set(q.mathTargetId, (qByMt.get(q.mathTargetId) || 0) + 1);
    const mtsNoQ = mts.filter((m) => !qByMt.has(m.nodeId));
    stats.mathTargetsNoQuestion += mtsNoQ.length;
    // 公式覆盖（同上游口径：math_targets.equations 或知识点证据）
    const coveredBy = [];
    for (const m of mts) for (const eq of m.equations || []) coveredBy.push(norm(eq));
    for (const n of nodes) for (const e of n.sourceEvidence || []) coveredBy.push(typeof e === "string" ? norm(e) : norm(e.quote));
    const formulas = detectFormulas(chunk.content || "");
    const uncoveredFormulas = formulas.filter((f) => {
      const core = f.replace(/^\$+|\$+$/g, "").trim();
      return !(core.length > 0 && coveredBy.some((c) => c.includes(core)));
    });
    stats.formulasDetected += formulas.length;
    stats.formulasCovered += formulas.length - uncoveredFormulas.length;
    const omissions = [];
    if (mtsNoQ.length) omissions.push(`${mtsNoQ.length} 个数学目标没有任何问题（${mtsNoQ.map((m) => m.rawId).join("、")}）`);
    if (uncoveredFormulas.length) omissions.push(`${uncoveredFormulas.length} 个公式未被数学目标或知识点证据覆盖`);
    if (omissions.length) {
      stats.omissionChunks++;
      lines.push(`## ${chunk.chunkId}${chunk.documentId ? `（${chunk.documentId}）` : ""}`);
      lines.push("");
      lines.push(`- 问题：保留 ${keptQs.length}（数学问 ${mathQs.length}）· 知识点 ${nodes.length} · 数学目标 ${mts.length} · 公式 ${formulas.length}（未覆盖 ${uncoveredFormulas.length}）`);
      for (const o of omissions) lines.push(`- ⚠️ ${o}`);
      if (mtsNoQ.length) {
        for (const m of mtsNoQ.slice(0, 8)) lines.push(`  - ${m.rawId} [${m.type}] ${String(m.statement).slice(0, 140)}`);
      }
      if (uncoveredFormulas.length) {
        for (const f of uncoveredFormulas.slice(0, 5)) lines.push(`  - 公式：${f.length > 70 ? f.slice(0, 67) + "…" : f}`);
      }
      lines.push("");
    }
  }
  lines.unshift(`汇总：chunks ${stats.chunks} · 数学目标 ${stats.mathTargets}（无问题代表 ${stats.mathTargetsNoQuestion}）· 公式 ${stats.formulasDetected}（未覆盖 ${stats.formulasDetected - stats.formulasCovered}）· 有遗漏的 chunks ${stats.omissionChunks} · 数学问 aspect 分布 ${JSON.stringify(stats.aspectCounts)}`);
  lines.push("");
  return { markdown: lines.join("\n"), stats };
}

function writeCoverageReport(outDir, run, inputSet, rows) {
  const { markdown, stats } = buildCoverageReport(inputSet, rows);
  const file = path.join(outDir, `${run}-q-coverage.md`);
  fs.writeFileSync(file, markdown, "utf8");
  return { file, stats };
}

module.exports = { buildCoverageReport, writeCoverageReport, detectFormulas };
