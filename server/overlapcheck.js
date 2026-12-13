"use strict";

/**
 * 独立“跨块重合度自查”：对已有 q-all 重新跑一次 OVERLAP_GLOBAL_PROMPT。
 * 只更新 qOverlapGlobal / overlapGlobal 剔除标记，不重跑问题生成。
 */
const fs = require("fs");
const path = require("path");
const { chatCompletion, newTokenStats } = require("./llm");
const { OVERLAP_PROMPT, OVERLAP_GLOBAL_PROMPT, fillTemplate, extractJson } = require("./prompts");
const { batchesOf } = require("./qutil");
const { buildStats } = require("./pipeline");
const { summarizeRows } = require("./correction");
const { outputPaths } = require("./scanner");
const { loadQuestionsFile, writeReviewFile } = require("./review");
const { writeBrowseFile } = require("./browsemd");
const { writeStatusFile } = require("./statusfile");
const { buildAuditData, writeAuditFiles } = require("./audit");
const { nowIso } = require("./util");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function loadExistingTokens(paths) {
  try {
    const d = JSON.parse(fs.readFileSync(paths.stats, "utf8"));
    const t = d && d.stats && d.stats.tokens;
    if (t && typeof t === "object") {
      const out = structuredClone(t);
      out.byStage = out.byStage || {};
      out.byChunk = out.byChunk || {};
      return out;
    }
  } catch {
    /* 无 stats */
  }
  return newTokenStats();
}

/**
 * 对 rows 原地重新跑跨块重合度检查。
 * @returns {Promise<{checked, flagged, kept, errors, changes, pairs, tokens, before, after}>}
 */
async function runCrossChunkAudit({ rows, settings, tokens, log = () => {}, stop = { stopped: false }, signal }) {
  const qOverlap = settings.pipeline.qOverlap || {};
  const threshold = Math.max(10, Math.min(100, Number(qOverlap.threshold) || 70));
  const model = settings.models[qOverlap.modelKey || "primary"];
  if (!model || !model.endpoint) throw new Error(`跨块重合度模型未配置：models.${qOverlap.modelKey || "primary"}`);
  const batchSize = Math.max(2, Math.min(200, Number(qOverlap.globalBatchSize) || 30));
  const before = summarizeRows(rows);
  const changes = [];
  const pairs = [];
  let checked = 0;
  let flagged = 0;
  let errors = 0;

  for (let start = 0; start < rows.length; start += batchSize) {
    if (stop.stopped) break;
    const batch = rows.slice(start, start + batchSize);
    const payload = batch.map((q, j) => ({
      index: start + j + 1,
      question: q.question,
      track: q.track === "math" ? "math" : "non-math",
      chunk: q.chunkIndex,
    }));
    let verdicts = null;
    try {
      const out = await chatCompletion(
        model,
        fillTemplate(OVERLAP_GLOBAL_PROMPT, { questions: JSON.stringify(payload, null, 1), threshold }),
        {
          timeoutMs: 180000,
          retries: 0,
          signal,
          tokens,
          stage: "跨块重合度复核",
        }
      );
      verdicts = extractJson(out);
      if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
    } catch (e) {
      errors++;
      if (!stop.stopped) log(`  跨块重合度复核批次失败（保留原判定）：${e.message}`);
      continue;
    }

    batch.forEach((q, j) => {
      const idx = start + j + 1;
      const v = verdicts.find((x) => x && (Number(x.index) === idx || x.question === q.question));
      if (!v) return;
      const overlap = Math.max(0, Math.min(100, Number(v.overlap) || 0));
      const dupIndex = Number.isInteger(v.dupOf) ? v.dupOf : null;
      const target = dupIndex != null && dupIndex >= 1 && dupIndex <= rows.length ? rows[dupIndex - 1] : null;
      const crossChunk = target && batch.includes(target) && target !== q && target.chunkIndex !== q.chunkIndex;
      const keep = !(v.keep === false && crossChunk && overlap >= threshold) || overlap < threshold || !target;
      q.qOverlapGlobal = {
        overlap,
        dupOf: target ? target.id : null,
        dupOfChunk: target ? target.chunkIndex : null,
        keep,
        reason: String(v.reason || "").slice(0, 200),
      };
      checked++;
      if (!keep && crossChunk) {
        flagged++;
        pairs.push({
          id: q.id,
          chunk: q.chunkIndex,
          question: q.question,
          overlap,
          dupOf: target.id,
          dupOfChunk: target.chunkIndex,
          dupOfQuestion: target.question,
          reason: q.qOverlapGlobal.reason,
        });
      }
      if (!keep && crossChunk) {
        if (!q.excluded) {
          q.excluded = true;
          q.excludedBy = "overlapGlobal";
          changes.push({ id: q.id, change: "excluded", before: "keep", after: "overlapGlobal" });
        } else if (q.excludedBy === "overlapGlobal") {
          changes.push({ id: q.id, change: "still-excluded", before: "overlapGlobal", after: "overlapGlobal" });
        }
      } else if (q.excludedBy === "overlapGlobal") {
        q.excluded = false;
        q.excludedBy = null;
        changes.push({ id: q.id, change: "re-included", before: "overlapGlobal", after: "keep" });
      }
    });
  }

  return {
    checked,
    flagged,
    kept: checked - flagged,
    errors,
    changes,
    pairs,
    before,
    after: summarizeRows(rows),
    threshold,
    batchSize,
    model: model.modelName || model.modelId || "?",
    tokens,
  };
}

/**
 * 对 rows 原地重新跑块内重合度检查（按 chunk 分组；只检查，不重跑）。
 */
async function runWithinChunkAudit({ rows, settings, tokens, log = () => {}, stop = { stopped: false }, signal, onlyFlagged = false }) {
  const qOverlap = settings.pipeline.qOverlap || {};
  const threshold = Math.max(10, Math.min(100, Number(qOverlap.threshold) || 70));
  const model = settings.models[qOverlap.modelKey || "primary"];
  if (!model || !model.endpoint) throw new Error(`块内重合度模型未配置：models.${qOverlap.modelKey || "primary"}`);
  const before = summarizeRows(rows);
  const changes = [];
  const pairs = [];
  const byChunk = new Map();
  for (const r of rows) {
    if (!byChunk.has(r.chunkIndex)) byChunk.set(r.chunkIndex, []);
    byChunk.get(r.chunkIndex).push(r);
  }
  const totalChunks = byChunk.size;
  let checked = 0;
  let flagged = 0;
  let errors = 0;
  let skippedChunks = 0;
  if (onlyFlagged) log("块内复核：仅复查已有重合 chunk（快速模式）");

  for (const [chunkIndex, group] of byChunk) {
    if (stop.stopped) break;
    if (group.length < 2) {
      skippedChunks++;
      continue;
    }
    if (onlyFlagged && !group.some((q) => (q.qOverlap && q.qOverlap.keep === false) || q.excludedBy === "overlap")) {
      skippedChunks++;
      continue;
    }
    const payload = group.map((q, j) => ({
      index: j + 1,
      question: q.question,
      ga: q.gaPair || "general",
      track: q.track === "math" ? "math" : "non-math",
    }));
    let verdicts = null;
    try {
      const out = await chatCompletion(
        model,
        fillTemplate(OVERLAP_PROMPT, { questions: JSON.stringify(payload, null, 1), threshold }),
        { timeoutMs: 180000, retries: 0, signal, tokens, stage: "块内重合度复核" }
      );
      verdicts = extractJson(out);
      if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
    } catch (e) {
      errors++;
      if (!stop.stopped) log(`  块内重合度复核失败（chunk ${chunkIndex}，保留原判定）：${e.message}`);
      continue;
    }

    group.forEach((q, j) => {
      const idx = j + 1;
      const v = verdicts.find((x) => x && (Number(x.index) === idx || x.question === q.question));
      if (!v) return;
      const overlap = Math.max(0, Math.min(100, Number(v.overlap) || 0));
      const dupNo = Number.isInteger(v.dupOf) ? v.dupOf : null;
      const target = dupNo != null && dupNo >= 1 && dupNo <= group.length ? group[dupNo - 1] : null;
      const keep = !(v.keep === false && target && target !== q && overlap >= threshold) || overlap < threshold || !target;
      q.qOverlap = {
        overlap,
        dupOf: target ? target.id : null,
        keep,
        reason: String(v.reason || "").slice(0, 200),
      };
      checked++;
      if (!keep && target && target !== q) {
        flagged++;
        pairs.push({
          id: q.id,
          chunk: q.chunkIndex,
          question: q.question,
          overlap,
          dupOf: target.id,
          dupOfChunk: target.chunkIndex,
          dupOfQuestion: target.question,
          reason: q.qOverlap.reason,
        });
        if (!q.excluded) {
          q.excluded = true;
          q.excludedBy = "overlap";
          changes.push({ id: q.id, change: "excluded", before: "keep", after: "overlap" });
        } else if (q.excludedBy === "overlap") {
          changes.push({ id: q.id, change: "still-excluded", before: "overlap", after: "overlap" });
        }
      } else if (q.excludedBy === "overlap") {
        q.excluded = false;
        q.excludedBy = null;
        changes.push({ id: q.id, change: "re-included", before: "overlap", after: "keep" });
      }
    });
  }

  return {
    checked,
    flagged,
    kept: checked - flagged,
    errors,
    changes,
    pairs,
    before,
    after: summarizeRows(rows),
    threshold,
    batchSize: null,
    model: model.modelName || model.modelId || "?",
    tokens,
    scope: "within",
    onlyFlagged,
    totalChunks,
    skippedChunks,
    checkedChunks: totalChunks - skippedChunks,
  };
}

function reportMarkdown({ stem, createdAt, audit, scope = "global" }) {
  const isWithin = scope === "within";
  const scopeLabel = isWithin ? "块内" : "跨块";
  const lines = [];
  lines.push(`# chunks-q ${scopeLabel}重合度复核报告 / ${isWithin ? "Within-Chunk" : "Cross-Chunk"} Overlap Recheck: ${stem}`);
  lines.push("");
  lines.push(`- 生成时间: ${createdAt}`);
  lines.push(`- 模型: ${audit.model} · 阈值: ${audit.threshold}%${audit.batchSize ? ` · 批大小: ${audit.batchSize}` : " · 按 chunk 分组"}`);
  lines.push(`- 检查问题: ${audit.checked} · 判重: ${audit.flagged} · 保留: ${audit.kept} · 批次失败: ${audit.errors}`);
  if (audit.scope === "within") lines.push(`- 复查范围: ${audit.onlyFlagged ? "仅已有重合 chunk" : "全部 chunk"} · 已复查 ${audit.checkedChunks}/${audit.totalChunks} 个 chunk`);
  lines.push("");
  lines.push(`> 本按钮只重新检查${scopeLabel}重合度并更新剔除标记，不重跑问题生成。`);
  lines.push("");
  lines.push("## 1. 检查前后");
  lines.push("");
  lines.push(`- 检查前：总 ${audit.before.generated} · 保留 ${audit.before.kept} · 剔除 ${audit.before.excluded}`);
  lines.push(`- 检查后：总 ${audit.after.generated} · 保留 ${audit.after.kept} · 剔除 ${audit.after.excluded}`);
  lines.push("");
  lines.push(`## 2. ${scopeLabel}判重（overlap >= 阈值且 keep=false）`);
  lines.push("");
  if (!audit.pairs.length) {
    lines.push(`无${scopeLabel}判重。`);
  } else {
    lines.push("| ID | Chunk | 问题 | 重合 | 与哪个问题 | 原因 |");
    lines.push("|---|---:|---|---:|---|---|");
    const cell = (s) => String(s == null ? "" : s).replace(/\|/g, "\\|").replace(/\n/g, " ");
    for (const p of audit.pairs) {
      lines.push(`| ${cell(p.id)} | ${p.chunk} | ${cell(p.question)} | ${p.overlap}% | ${cell(p.dupOf)}（chunk ${p.dupOfChunk}）：${cell(p.dupOfQuestion)} | ${cell(p.reason)} |`);
    }
  }
  lines.push("");
  lines.push("## 3. 剔除状态变化");
  lines.push("");
  if (!audit.changes.length) {
    lines.push("无剔除状态变化。");
  } else {
    lines.push("| ID | 变化 | 之前 | 之后 |");
    lines.push("|---|---|---|---|");
    for (const c of audit.changes) lines.push(`| ${c.id} | ${c.change} | ${c.before} | ${c.after} |`);
  }
  lines.push("");
  lines.push("## 4. Token usage");
  lines.push("");
  if (audit.tokens) {
    const n = (v) => Number(v || 0).toLocaleString("en-US");
    lines.push(`- 当前累计（含此前生成/检查）：${n(audit.tokens.calls)} calls · prompt ${n(audit.tokens.promptTokens)} + completion ${n(audit.tokens.completionTokens)} = **${n(audit.tokens.totalTokens)} tokens**${audit.tokens.missingUsage ? ` · ${audit.tokens.missingUsage} calls missing usage` : ""}`);
    const stages = Object.entries(audit.tokens.byStage || {});
    if (stages.length) {
      lines.push("");
      lines.push("| Stage | Calls | Prompt | Completion | Total |");
      lines.push("|---|---:|---:|---:|---:|");
      for (const [name, v] of stages) lines.push(`| ${name} | ${n(v.calls)} | ${n(v.promptTokens)} | ${n(v.completionTokens)} | ${n(v.totalTokens)} |`);
    }
  } else {
    lines.push("（无 token 记录）");
  }
  lines.push("");
  return lines.join("\n") + "\n";
}

/**
 * 独立运行：加载已有结果，重跑跨块检查，更新 q/q-all/stats/review/status/meta，并写报告。
 */
async function runOverlapCheck({ scope = "global", onlyFlagged = false, inputPath, outDir, run: runArg = "", settings, log = () => {}, stop = { stopped: false }, signal }) {
  const run = String(runArg || "").trim() || require("path").basename(outDir).replace(/-q$/, "") || "run";
  void inputPath; void log;
  const paths = outputPaths(outDir, run);
  let rows = loadQuestionsFile(paths.qAll);
  if (!rows.length) rows = loadQuestionsFile(paths.q);
  if (!rows.length) throw new Error(`未找到问题生成记录：${paths.qAll} / ${paths.q}`);
  const tokens = loadExistingTokens(paths);
  const oldStats = readJson(paths.stats, null);
  const started = Date.now();
  const audit = scope === "within"
    ? await runWithinChunkAudit({ rows, settings, tokens, log, stop, signal, onlyFlagged })
    : await runCrossChunkAudit({ rows, settings, tokens, log, stop, signal });
  const keptRows = rows.filter((r) => !r.excluded);
  const allGas = [...new Set(rows.map((r) => r.gaPair || r.perspective).filter(Boolean))];
  const fullStats = buildStats({ questions: rows, gaPairNames: allGas, sampleSummary: oldStats?.stats?.sampleCheck || null });
  fullStats.tokens = { ...tokens, byStage: { ...tokens.byStage }, byChunk: tokens.byChunk };
  writeStatusFile(paths.status, rows, fullStats.tokens);
  const writeJsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  writeJsonl(paths.qAll, rows);
  writeJsonl(paths.q, keptRows);
  fs.writeFileSync(paths.stats, JSON.stringify({ stem, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");
  writeReviewFile(paths, { run, rows, stats: fullStats });
  writeBrowseFile(paths, { run, rows, outDir: path.dirname(paths.qAll) });

  const targetPath = scope === "within" ? paths.withinCheck : paths.crossCheck;
  const report = reportMarkdown({ stem, createdAt: nowIso(), audit, scope });
  fs.writeFileSync(targetPath, report, "utf8");

  try {
    const promptAudit = { stages: { knowledgeAnalysis: "", perspectivePlanning: "", knowledgeGeneration: "" }, instances: [], samples: [] };
    const auditData = buildAuditData({
      run, mode: "single", inputPaths: [], outDir, createdAt: nowIso(), durationSec: Math.round((Date.now() - started) / 1000),
      settings, rows, stats: fullStats, tokens: fullStats.tokens, promptAudit: { samples: [], instances: [] }, planRecords: [], contextFailures: [],
    });
    writeAuditFiles(paths, auditData);
  } catch (e) {
    log(`审计报告重写失败（不影响重合度复核结果）：${e.message}`);
  }

  const oldMeta = readJson(paths.meta, {});
  // 手动重合度复核推进工作流：awaiting_manual_review / overlap_audit_completed → overlap_audit_completed
  const workflow = oldMeta.workflow && typeof oldMeta.workflow === "object" ? oldMeta.workflow : { status: "awaiting_manual_review", stages: {}, overlapAudit: null };
  workflow.status = workflow.status === "finalized" ? "finalized" : "overlap_audit_completed";
  workflow.overlapAudit = {
    scope,
    checked: audit.checked,
    flagged: audit.flagged,
    kept: audit.kept,
    errors: audit.errors,
    threshold: audit.threshold,
    report: path.basename(targetPath),
    at: nowIso(),
  };
  workflow.updatedAt = nowIso();
  const meta = {
    ...oldMeta, tool: oldMeta.tool || "chunks-q", stem, input: inputPath, outDir,
    [scope === "within" ? "withinCheckedAt" : "crossCheckedAt"]: nowIso(), tokens: fullStats.tokens,
    counts: { run, questions: rows.length, kept: keptRows.length, excluded: rows.length - keptRows.length },
    workflow,
    files: {
      ...(oldMeta.files || {}),
      questions: path.basename(paths.q),
      questionsAll: path.basename(paths.qAll),
      status: path.basename(paths.status),
      stats: path.basename(paths.stats),
      review: path.basename(paths.review),
      ...(scope === "within" ? { withinCheck: path.basename(paths.withinCheck) } : { crossCheck: path.basename(paths.crossCheck) }),
    },
    ...(scope === "within"
      ? { withinCheck: { checked: audit.checked, flagged: audit.flagged, kept: audit.kept, errors: audit.errors, threshold: audit.threshold } }
      : { crossCheck: { checked: audit.checked, flagged: audit.flagged, kept: audit.kept, errors: audit.errors, threshold: audit.threshold } }),
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  return {
    ok: true, outDir, stem,
    [scope === "within" ? "withinCheckPath" : "crossCheckPath"]: targetPath,
    scope,
    checked: audit.checked, flagged: audit.flagged, kept: audit.kept, errors: audit.errors,
    onlyFlagged: audit.onlyFlagged, checkedChunks: audit.checkedChunks, totalChunks: audit.totalChunks, skippedChunks: audit.skippedChunks,
    before: audit.before, after: audit.after, durationSec: Math.round((Date.now() - started) / 1000),
  };
}

function runCrossChunkCheck(opts) { return runOverlapCheck({ ...opts, scope: "global" }); }
function runWithinChunkCheck(opts) { return runOverlapCheck({ ...opts, scope: "within" }); }

module.exports = { runWithinChunkAudit, runCrossChunkAudit, runOverlapCheck, runWithinChunkCheck, runCrossChunkCheck, reportMarkdown };
