"use strict";

/**
 * 自查纠错（手动/可选）：对已有产物中格式自查拒绝的问题，按其 generationType 用
 * 对应生成提示词 + 问题行自带的来源上下文（chunkContent）整条重跑一次，再自查一次。
 * 不修改上游知识点/知识群数据；不区分处理跨教材与教材内（上下文已带来源标注）。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const { INDIVIDUAL_GENERATION_PROMPT_EN, WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN, CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN, FORMAT_CHECK_PROMPT, fillTemplate, extractJson } = require("./prompts");
const { autoEvidence, batchesOf } = require("./qutil");
const { outputPaths } = require("./scanner");
const { loadQuestionsFile, writeReviewFile } = require("./review");
const { writeBrowseFile } = require("./browsemd");
const { writeStatusFile } = require("./statusfile");
const { buildStats } = require("./pipeline");
const { summarizeRows } = require("./correction");
const { buildAuditData, writeAuditFiles } = require("./audit");
const { sleep, nowIso } = require("./util");

const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex");
const TEMPLATES = {
  individual: INDIVIDUAL_GENERATION_PROMPT_EN,
  within_document_group: WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
  cross_document_group: CROSS_DOCUMENT_GROUP_GENERATION_PROMPT_EN,
};

function runFormatCheck(rows) {
  for (const r of rows || []) {
    const text = String(r.question || "");
    // 与 pipeline 的规则保持一致会由 pipeline.runFormatCheck 处理；这里独立运行时内联最小检查
    const { formatCheckQuestion } = require("./pipeline");
    r.formatCheck = formatCheckQuestion(text);
  }
}

async function auditExistingRowsFormat({ rows, settings, judgeModel, tokens, log, stop, signal }) {
  runFormatCheck(rows);
  const ruleRejected = rows.filter((r) => r.formatCheck && r.formatCheck.ok === false).length;
  const result = { ruleRejected, llmChecked: 0, llmFlagged: 0, llmError: "", ruleOnly: true };
  const llmEnabled = settings.pipeline.formatCheck?.enabled !== false;
  if (!llmEnabled) {
    result.llmError = "formatCheck.enabled=false（仅规则式）";
  } else if (!judgeModel || !judgeModel.endpoint) {
    result.llmError = "judge 模型未配置接口（仅规则式）";
  } else {
    result.ruleOnly = false;
    const fmtBatch = Math.max(2, Math.min(200, Number(settings.pipeline.formatCheck?.batchSize) || 16));
    for (const batch of batchesOf(rows, fmtBatch)) {
      if (stop.stopped) break;
      const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, turn: 1 }));
      try {
        const out = await chatCompletion(judgeModel, fillTemplate(FORMAT_CHECK_PROMPT, { questions: JSON.stringify(payload, null, 1) }), { timeoutMs: 180000, signal, tokens, stage: "自查纠错预检(格式)" });
        const verdicts = extractJson(out);
        if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
        batch.forEach((q, i) => {
          const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
          if (!v) return;
          q.formatLlm = { keep: v.keep !== false, issue: String(v.issue || "").slice(0, 120), reason: String(v.reason || "").slice(0, 200) };
          if (q.formatLlm.keep === false) result.llmFlagged++;
        });
        result.llmChecked += batch.length;
      } catch (e) {
        result.llmError = e.message;
        if (!stop.stopped) log(`  预检(LLM)批次失败：${e.message}`);
      }
    }
  }
  for (const r of rows) {
    const fmtFail = r.formatCheck && r.formatCheck.ok === false;
    const llmFail = r.formatLlm && r.formatLlm.keep === false;
    if (fmtFail) {
      r.excluded = true;
      r.excludedBy = "format";
      r.exclusionReason = (r.formatCheck.hits || []).join("；");
    } else if (llmFail) {
      r.excluded = true;
      r.excludedBy = "formatLlm";
      r.exclusionReason = r.formatLlm.reason || r.formatLlm.issue || "";
    } else if (r.excludedBy === "format" || r.excludedBy === "formatLlm") {
      r.excluded = false;
      r.excludedBy = null;
      r.exclusionReason = null;
    }
  }
  return result;
}

/**
 * 对格式拒绝的问题逐条重跑（plan 一题一调用的设计使逐条修正天然成立）。
 * 重跑使用问题行自带 chunkContent（已按教材标注的合并上下文）作为来源上下文。
 */
async function runSelfCorrectionOnRows({ rows, settings, qModel, judgeModel, tokens, tokensByChunk, log = () => {}, stop = { stopped: false }, signal }) {
  const before = summarizeRows(rows);
  const rejected = rows.filter((r) => r.excludedBy === "format" || r.excludedBy === "formatLlm");
  log(`自查纠错：格式拒绝 ${rejected.length} 问，逐条重跑（每问一次调用）`);
  const blockResults = [];
  const fmtBatch = Math.max(2, Math.min(200, Number(settings.pipeline.formatCheck?.batchSize) || 16));
  for (const old of rejected) {
    if (stop.stopped) break;
    const template = TEMPLATES[old.generationType] || TEMPLATES.individual;
    const prompt = fillTemplate(template, {
      plans: JSON.stringify([{ plan_id: old.planId || old.id, group_id: old.groupId || null, knowledge_targets: old.knowledgeTargets || [], upstream_decision: "accepted" }]),
      inventory: JSON.stringify((old.knowledgeTargets || []).map((nid) => ({ node_id: nid }))),
      contextText: old.chunkContent,
      question_language: "English",
    });
    const corrTok = newTokenStats();
    let question = "";
    let error = "";
    for (let attempt = 1; attempt <= 2 && !question; attempt++) {
      try {
        const out = await chatCompletion({ ...qModel, maxTokens: Math.max(Number(qModel.maxTokens) || 4096, 2048) }, prompt, {
          timeoutMs: 600000, signal, tokens, stage: `自查纠错(${old.id})`,
          onUsage: (u) => recordUsage(corrTok, `自查纠错(${old.id})`, u),
        });
        const parsed = extractJson(out);
        const it = Array.isArray(parsed) ? parsed.find((x) => x && (x.plan_id === (old.planId || old.id))) || parsed[0] : null;
        question = String(it && it.question || "").trim();
        if (!question) error = "模型未返回可用问题";
      } catch (e) {
        if (stop.stopped) break;
        if (attempt === 2) error = e.message;
        else await sleep(3000);
      }
    }
    const result = { planId: old.planId || old.id, questionId: old.id, generationType: old.generationType, status: "skipped", oldQuestion: old.question, newQuestion: "", error };
    if (question) {
      old.question = question;
      old.manualReview = old.manualReview === "edited" ? "edited" : old.manualReview;
      runFormatCheck([old]);
      if (settings.pipeline.formatCheck?.enabled !== false && judgeModel && judgeModel.endpoint) {
        try {
          const out = await chatCompletion(judgeModel, fillTemplate(FORMAT_CHECK_PROMPT, { questions: JSON.stringify([{ index: 1, question: old.question, turn: 1 }], null, 1) }), { timeoutMs: 180000, signal, tokens, stage: `自查纠错复核(${old.id})` });
          const verdicts = extractJson(out);
          const v = Array.isArray(verdicts) && verdicts[0];
          old.formatLlm = v ? { keep: v.keep !== false, issue: String(v.issue || "").slice(0, 120), reason: String(v.reason || "").slice(0, 200) } : null;
        } catch (e) {
          if (!stop.stopped) log(`  复核失败（${old.id}，仅保留规则式结果）：${e.message}`);
        }
      }
      const stillBad = (old.formatCheck && old.formatCheck.ok === false) || (old.formatLlm && old.formatLlm.keep === false);
      if (stillBad) {
        old.excluded = true;
        old.excludedBy = old.formatCheck && old.formatCheck.ok === false ? "format" : "formatLlm";
        old.exclusionReason = old.formatCheck && old.formatCheck.ok === false ? (old.formatCheck.hits || []).join("；") : old.formatLlm.reason || old.formatLlm.issue;
        result.status = "still_rejected";
      } else {
        old.excluded = false;
        old.excludedBy = null;
        old.exclusionReason = null;
        result.status = "replaced";
      }
      result.newQuestion = old.question;
      if (corrTok.calls) tokensByChunk[old.chunkIndex] = { calls: corrTok.calls, totalTokens: corrTok.totalTokens };
    } else {
      result.status = "generation_failed";
    }
    blockResults.push(result);
    log(`  ${old.id}：${result.status}`);
  }
  const after = summarizeRows(rows);
  return { before, after, blocks: blockResults };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

/** 独立执行一次自查纠错（不重新生成全部问题）。 */
async function runStandaloneCorrection({ outDir, run, settings, log = () => {}, stop = { stopped: false }, signal }) {
  const paths = outputPaths(outDir, run);
  let rows = loadQuestionsFile(paths.qAll);
  if (!rows.length) rows = loadQuestionsFile(paths.q);
  if (!rows.length) throw new Error(`未找到问题生成记录：${paths.qAll}`);
  const qModel = settings.models[settings.pipeline.questionGen?.modelKey || "primary"];
  const judgeModel = settings.models[settings.pipeline.questionCheck?.modelKey] || settings.models.judge;
  const tokens = readJson(paths.stats, {}).stats?.tokens || newTokenStats();
  if (!tokens.byStage) tokens.byStage = {};
  const tokensByChunk = {};
  const started = Date.now();
  const precheck = await auditExistingRowsFormat({ rows, settings, judgeModel, tokens, log, stop, signal });
  const data = await runSelfCorrectionOnRows({ rows, settings, qModel, judgeModel, tokens, tokensByChunk, log, stop, signal });
  const keptRows = rows.filter((r) => !r.excluded);
  const fullStats = buildStats({ rows, plans: [], packets: new Map(), inputSet: { mode: rows[0]?.scope || "single", nodes: { size: 0 }, chunks: [], groups: [], documents: [] }, contextFailures: [], sampleSummary: readJson(paths.stats, null)?.stats?.sampleCheck || null });
  fullStats.tokens = tokens;
  writeStatusFile(paths.status, rows);
  const writeJsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  writeJsonl(paths.qAll, rows);
  writeJsonl(paths.q, keptRows);
  fs.writeFileSync(paths.stats, JSON.stringify({ run, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");
  writeReviewFile(paths, { run, rows, stats: fullStats });
  writeBrowseFile(paths, { run, rows, outDir: path.dirname(paths.qAll) });
  const targetPath = paths.correction;
  const corrMd = require("./correction").correctionMarkdown({
    run, createdAt: nowIso(), enabled: true,
    generationModel: qModel.modelName || "", judgeModel: judgeModel?.modelName || "",
    generationPromptMd5: "-", formatPromptMd5: md5(FORMAT_CHECK_PROMPT), formatPrompt: FORMAT_CHECK_PROMPT,
    before: data.before, precheck, after: data.after, blocks: data.blocks,
  });
  fs.writeFileSync(targetPath, corrMd, "utf8");
  try {
    const auditData = buildAuditData({ run, mode: rows[0]?.scope || "single", inputPaths: [], outDir, createdAt: nowIso(), durationSec: Math.round((Date.now() - started) / 1000), settings, rows, stats: fullStats, tokens, promptAudit: { samples: [], instances: [] }, planRecords: [], contextFailures: [] });
    writeAuditFiles(paths, auditData);
  } catch (e) {
    log(`审计报告重写失败（不影响自查纠错结果）：${e.message}`);
  }
  const meta = readJson(paths.meta, {});
  meta.correctedAt = nowIso();
  meta.selfCorrect = { before: data.before, after: data.after, blocks: data.blocks.length };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  return { ok: true, outDir, run, correctionPath: targetPath, before: data.before, after: data.after, blocks: data.blocks, totalQuestions: rows.length, keptQuestions: keptRows.length };
}

module.exports = { runSelfCorrectionOnRows, runStandaloneCorrection, auditExistingRowsFormat };
