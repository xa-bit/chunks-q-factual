"use strict";

/**
 * 质量控制重跑（浏览区「质量控制」入口）：
 * - kind=format：规则式格式自查重跑（零 LLM，即时；只读问题文本）。
 * - kind=qcheck：Q 检查（judge LLM 打分，问题质量分析）。
 *
 * 语义与管线一致：
 * - 未通过 → excluded=true / excludedBy / exclusionReason（原因随行落盘，预览界面直接列出）；
 * - 之前未通过、本次通过 → 恢复保留（人工 rejected 的行不受影响）；
 * - 人工审阅结论（manualReview）优先于自动标记；
 * - 写回 q / q-all / stats / review / status，并更新 meta 的 QC 记录。
 */

const fs = require("fs");
const path = require("path");
const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const { FORMAT_CHECK_PROMPT, QCHECK_PROMPT, fillTemplate, extractJson } = require("./prompts");
const { batchesOf } = require("./qutil");
const { buildStats, loadQuestionRows, runFormatCheck } = require("./pipeline");
const { outputPaths } = require("./scanner");
const { loadQuestionsFile, writeReviewFile } = require("./review");
const { writeBrowseFile } = require("./browsemd");
const { writeStatusFile } = require("./statusfile");
const { nowIso } = require("./util");

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJsonl(file, list) {
  fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
}

/** 汇总剔除标记（与管线同一优先级；人工结论覆盖自动标记）。 */
function applyExclusions(rows) {
  for (const r of rows) {
    if (r.manualReview === "rejected") {
      r.excluded = true;
      r.excludedBy = "manual";
      r.exclusionReason = "人工审阅拒绝";
    } else if (r.manualReview === "accepted" || r.manualReview === "edited") {
      r.excluded = false;
      r.excludedBy = null;
      r.exclusionReason = null;
    } else if (r.formatCheck && r.formatCheck.ok === false) {
      r.excluded = true;
      r.excludedBy = "format";
      r.exclusionReason = (r.formatCheck.hits || []).join("；");
    } else if (r.formatLlm && r.formatLlm.keep === false) {
      r.excluded = true;
      r.excludedBy = "formatLlm";
      r.exclusionReason = r.formatLlm.reason || r.formatLlm.issue || "";
    } else if (r.qOverlapGlobal && r.qOverlapGlobal.keep === false) {
      r.excluded = true;
      r.excludedBy = "overlapGlobal";
      r.exclusionReason = r.qOverlapGlobal.reason || "";
    } else if (r.qCheck && r.qCheck.keep === false) {
      r.excluded = true;
      r.excludedBy = "qCheck";
      r.exclusionReason = r.qCheck.reason || "";
    } else {
      r.excluded = false;
      r.excludedBy = null;
      r.exclusionReason = null;
    }
  }
}

function writeBack({ outDir, run, rows, tokens, qcRecord }) {
  const paths = outputPaths(outDir, run);
  const keptRows = rows.filter((r) => !r.excluded);
  const allTypes = [...new Set(rows.map((r) => r.generationType || r.perspective).filter(Boolean))];
  const fullStats = buildStats({ rows, plans: [], packets: new Map(), inputSet: { mode: "single", nodes: { size: 0 }, chunks: [], groups: [], documents: [], relations: [] }, contextFailures: [], sampleSummary: readJson(paths.stats, null)?.stats?.sampleCheck || null });
  fullStats.tokens = tokens;
  writeStatusFile(paths.status, rows);
  writeJsonl(paths.qAll, rows);
  writeJsonl(paths.q, keptRows);
  fs.writeFileSync(paths.stats, JSON.stringify({ run, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");
  writeReviewFile(paths, { run, rows, stats: fullStats });
  writeBrowseFile(paths, { run, rows, outDir: path.dirname(paths.qAll) });
  const meta = readJson(paths.meta, {});
  meta.qcRuns = meta.qcRuns || [];
  meta.qcRuns.push({ ...qcRecord, counts: { total: rows.length, kept: keptRows.length, excluded: rows.length - keptRows.length } });
  meta.counts = { run, questions: rows.length, kept: keptRows.length, excluded: rows.length - keptRows.length };
  if (meta.workflow) {
    meta.workflow.updatedAt = nowIso();
    if (meta.workflow.stages && meta.workflow.stages.manual_review) {
      // 审阅计数保持不变（QC 重跑不改人工结论）
    }
  }
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  return { keptRows, fullStats };
}

/**
 * @param {Object} p
 * @param {"format"|"qcheck"} p.kind
 */
async function runQcCheck({ outDir, run, kind, settings, log = () => {}, stop = { stopped: false }, signal }) {
  const paths = outputPaths(outDir, run);
  const rows = loadQuestionsFile(paths.qAll);
  if (!rows.length) rows = loadQuestionsFile(paths.q);
  if (!rows.length) throw new Error(`未找到问题生成记录：${paths.qAll}`);
  const judgeModel = settings.models[settings.pipeline.questionCheck?.modelKey] || settings.models.judge;
  const tokens = newTokenStats();
  let checked = 0;
  let flagged = 0;
  const failures = [];

  if (kind === "format") {
    runFormatCheck(rows);
    checked = rows.length;
    for (const r of rows) {
      if (r.formatCheck && r.formatCheck.ok === false) {
        flagged++;
        failures.push({ id: r.id, question: r.question, generationType: r.generationType, reason: (r.formatCheck.hits || []).join("；") });
      }
    }
    log(`规则式格式自查：${checked} 问已查，${flagged} 问命中来源指向表述`);
  } else if (kind === "qcheck") {
    if (!judgeModel || !judgeModel.endpoint) throw new Error("Q 检查需要 judge 模型（设置页配置接口地址）");
    if ((!judgeModel.provider || judgeModel.provider !== "local") && !judgeModel.apiKey) {
      throw new Error("judge 模型未配置 API Key——云端接口（DeepSeek 等）需要密钥。请在设置页 judge 模型填写 API Key 后重试。");
    }
    const batchSize = Math.max(2, Math.min(200, Number(settings.pipeline.questionCheck?.batchSize) || 8));
    let batchErrors = 0;
    let lastBatchError = "";
    for (const batch of batchesOf(rows, batchSize)) {
      if (stop.stopped) break;
      const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, ga: q.perspective || q.gaPair || "general", knowledge_targets: q.knowledgeTargets || [], context_excerpt: (q.chunkContent || "").slice(0, 600) }));
      let verdicts = [];
      try {
        const out = await chatCompletion(judgeModel, fillTemplate(QCHECK_PROMPT, { questions: JSON.stringify(payload, null, 1) }), {
          timeoutMs: 180000, retries: 1, signal, tokens, stage: "Q 检查(质量控制)",
        });
        verdicts = extractJson(out) || [];
      } catch (e) {
        batchErrors++;
        lastBatchError = e.message;
        if (!stop.stopped) log(`  Q 检查批次失败（保留该批原状）：${e.message}`);
        continue;
      }
      batch.forEach((q, i) => {
        const v = Array.isArray(verdicts) ? verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question)) : null;
        const keep = v ? v.keep !== false : true;
        q.qCheck = { keep, reason: (v && v.reason) || "" };
        checked++;
        if (!keep) {
          flagged++;
          failures.push({ id: q.id, question: q.question, generationType: q.generationType, reason: q.qCheck.reason || "未通过质量分析" });
        }
      });
    }
    if (checked === 0 && batchErrors > 0) {
      throw new Error(`Q 检查全部批次失败（${batchErrors} 批）：${lastBatchError}`);
    }
    log(`Q 检查：${checked} 问已查，${flagged} 问未通过${batchErrors ? `（${batchErrors} 批失败被跳过）` : ""}（judge: ${judgeModel.modelName || judgeModel.modelId}）`);
  } else {
    throw new Error(`未知 QC 类型: ${kind}`);
  }

  applyExclusions(rows);
  const { keptRows, fullStats } = writeBack({ outDir, run, rows, tokens, qcRecord: { kind, checked, flagged, at: nowIso(), model: kind === "qcheck" ? (judgeModel.modelName || judgeModel.modelId) : "rule-based" } });

  return {
    ok: true,
    kind,
    checked,
    flagged,
    failures,
    counts: { total: rows.length, kept: keptRows.length, excluded: rows.length - keptRows.length },
    stats: fullStats,
  };
}

module.exports = { runQcCheck };
