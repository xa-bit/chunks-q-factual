"use strict";

/**
 * Stage 4 人工审阅操作（浏览区「接受 / 拒绝 / 编辑 / 完成审阅」的后端实现）：
 * - applyManualReview：对单个问题落盘人工审阅结论（accept/reject/edit），同步重写
 *   q/q-all/stats/review/status 与 meta.workflow；
 * - finalizeWorkflow：人工审阅完成，工作流状态 → finalized。
 *
 * 语义：
 *   accept  → manualReview="accepted"，覆盖自动剔除标记（excluded=false）
 *   reject  → manualReview="rejected"，excluded=true, excludedBy="manual"
 *   edit    → 更新问题文本 + manualReview="edited"，excluded=false
 * 自动检查标记（qCheck/qOverlap/format*）保留原值，仅被人工结论覆盖最终保留状态。
 */

const fs = require("fs");
const path = require("path");
const { outputPaths } = require("./scanner");
const { buildStats, loadQuestionRows } = require("./pipeline");
const { loadQuestionsFile, writeReviewFile } = require("./review");
const { writeBrowseFile } = require("./browsemd");
const { writeStatusFile } = require("./statusfile");
const { nowIso } = require("./util");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonl(file, list) {
  fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
}

/** 通用写回：按当前 rows 重写 q/q-all/stats/review/status + meta.workflow 审阅计数 */
function detectRun(outDir) {
  try {
    const found = fs.readdirSync(outDir).filter((f) => /-q-all\.jsonl$/i.test(f));
    if (found.length) return found[0].replace(/-q-all\.jsonl$/i, "");
  } catch { /* 忽略 */ }
  return path.basename(outDir);
}

function writeBackReviewState({ paths, run, rows }) {
  const keptRows = rows.filter((r) => !r.excluded);
  const allGas = [...new Set(rows.map((r) => r.gaPair || r.perspective).filter(Boolean))];
  const oldStats = readJson(paths.stats, null);
  const fullStats = buildStats({ questions: rows, gaPairNames: allGas, sampleSummary: oldStats?.stats?.sampleCheck || null });
  const oldTokens = oldStats?.stats?.tokens;
  if (oldTokens) fullStats.tokens = oldTokens;
  writeStatusFile(paths.status, rows, oldTokens || null);
  writeJsonl(paths.qAll, rows);
  writeJsonl(paths.q, keptRows);
  fs.writeFileSync(paths.stats, JSON.stringify({ run, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");
  writeReviewFile(paths, { run, rows, stats: fullStats });
  writeBrowseFile(paths, { run, rows, outDir: path.dirname(paths.qAll) });

  const oldMeta = readJson(paths.meta, {});
  const workflow = oldMeta.workflow && typeof oldMeta.workflow === "object"
    ? oldMeta.workflow
    : { status: "awaiting_manual_review", stages: {}, overlapAudit: null };
  workflow.stages = workflow.stages && typeof workflow.stages === "object" ? workflow.stages : {};
  workflow.stages.manual_review = {
    status: workflow.status === "finalized" ? "completed" : "in_progress",
    accepted: fullStats.manualReview.accepted,
    rejected: fullStats.manualReview.rejected,
    edited: fullStats.manualReview.edited,
    pending: fullStats.manualReview.pending,
  };
  workflow.updatedAt = nowIso();
  const meta = {
    ...oldMeta,
    counts: { run, questions: rows.length, kept: keptRows.length, excluded: rows.length - keptRows.length },
    workflow,
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  return { fullStats, keptRows, workflow };
}

/**
 * 对单个问题应用人工审阅结论并写回全部产物。
 * @param {Object} p
 * @param {string} p.inputPath -chunks.jsonl
 * @param {string} p.outDir 结果目录
 * @param {string} p.id 问题 ID（<stem>-q<N>）
 * @param {"accept"|"reject"|"edit"} p.action
 * @param {string} [p.question] action=edit 时的新问题文本
 */
function applyManualReview({ inputPath, outDir, run: runArg, id, action, question }) {
  void inputPath;
  const run = String(runArg || "").trim() || detectRun(outDir);
  const paths = outputPaths(outDir, run);
  const { questions: rows } = loadQuestionRows(paths);
  if (!rows.length) throw new Error(`未找到问题生成记录：${paths.qAll}`);
  const row = rows.find((r) => r.id === id);
  if (!row) throw new Error(`未找到问题：${id}`);
  if (action === "edit") {
    const text = String(question || "").trim();
    if (!text) throw new Error("编辑后的问题描述为空");
    row.question = text;
    row.manualReview = "edited";
    // 人工编辑覆盖自动剔除：除非人工此前明确拒绝
    if (row.excludedBy !== "manual") {
      row.excluded = false;
      row.excludedBy = null;
    }
  } else if (action === "accept") {
    row.manualReview = "accepted";
    row.excluded = false;
    row.excludedBy = null; // 人工接受覆盖自动剔除
  } else if (action === "reject") {
    row.manualReview = "rejected";
    row.excluded = true;
    row.excludedBy = "manual";
  } else {
    throw new Error(`未知审阅操作：${action}`);
  }
  const { fullStats, keptRows, workflow } = writeBackReviewState({ paths, run, rows });
  return {
    ok: true,
    id: row.id,
    action,
    manualReview: row.manualReview,
    excluded: row.excluded,
    excludedBy: row.excludedBy || null,
    question: row.question,
    counts: { total: rows.length, kept: keptRows.length, excluded: rows.length - keptRows.length },
    manualReviewSummary: fullStats.manualReview,
    workflow,
  };
}

/** 人工审阅完成：工作流状态 → finalized（手动审阅是合法终点，重合度复核为可选步骤） */
function finalizeWorkflow({ inputPath, outDir, run: runArg }) {
  void inputPath;
  const run = String(runArg || "").trim() || detectRun(outDir);
  const paths = outputPaths(outDir, run);
  const { questions: rows } = loadQuestionRows(paths);
  if (!rows.length) throw new Error(`未找到问题生成记录：${paths.qAll}`);
  const oldMeta = readJson(paths.meta, {});
  const workflow = oldMeta.workflow && typeof oldMeta.workflow === "object"
    ? oldMeta.workflow
    : { status: "awaiting_manual_review", stages: {}, overlapAudit: null };
  workflow.status = "finalized";
  const reviewed = rows.filter((r) => r.manualReview).length;
  workflow.stages = workflow.stages && typeof workflow.stages === "object" ? workflow.stages : {};
  workflow.stages.manual_review = {
    ...(workflow.stages.manual_review || {}),
    status: "completed",
    reviewed,
    total: rows.length,
  };
  workflow.finalizedAt = nowIso();
  workflow.updatedAt = nowIso();
  const meta = { ...oldMeta, workflow };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  return {
    ok: true,
    workflow,
    counts: { total: rows.length, kept: rows.filter((r) => !r.excluded).length, reviewed },
  };
}

/** 读取工作流状态（浏览页展示；无 meta 时按文件推断） */
function workflowStatus(paths) {
  const meta = readJson(paths.meta, null);
  if (meta && meta.workflow) return meta.workflow;
  if (meta && meta.createdAt) return { status: "awaiting_manual_review", stages: {}, overlapAudit: null, legacy: true };
  return null;
}

module.exports = { applyManualReview, finalizeWorkflow, workflowStatus, writeBackReviewState };
