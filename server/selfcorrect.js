"use strict";

/**
 * 独立运行“自查纠错”：
 * - runSelfCorrectionOnRows：对已有问题行执行一次格式拒绝 → chunk+GA 整块重跑 → 再自查；
 * - runStandaloneCorrection：加载已有 chunks + q-all，运行上述修正，并更新 q/q-all/stats/review/audit/meta。
 *
 * 与 pipeline 内的自动自查修正共享同一套 rerun 规则；本模块不参与完整生成流程。
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { chatCompletion, newTokenStats, recordUsage } = require("./llm");
const { FORMAT_CHECK_PROMPT, KNOWLEDGE_ANALYSIS_PROMPT_EN, PERSPECTIVE_PLANNING_PROMPT_EN, KNOWLEDGE_QUESTION_PROMPT_EN, fillTemplate, contextPreambleBlock, extractJson } = require("./prompts");
const { autoEvidence, batchesOf, questionChunkContent } = require("./qutil");
const { resolvePerspectiveDef } = require("./ga");
const {
  buildQuestionPrompt,
  toQuestionRow,
  parseGenItems,
  assignQuestionShares,
  runFormatCheck,
  mergeTokenStats,
  buildStats,
  questionTemplateFor,
  loadChunksInput,
} = require("./pipeline");
const { collectCorrectionBlocks, correctionMarkdown, summarizeRows } = require("./correction");
const { outputPaths, chunksStem } = require("./scanner");
const { loadQuestionsFile, writeReviewFile } = require("./review");
const { writeStatusFile } = require("./statusfile");
const { buildAuditData, writeAuditFiles } = require("./audit");
const { sleep, nowIso } = require("./util");

const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex");

/**
 * 独立纠错前的“现状复检”：不能只依赖上次运行留下的 formatCheck/formatLlm 标记
 * （旧结果可能 formatLlm=null，或提示词已更新）。先对现有全部问题重新跑规则式 + LLM 格式自查，
 * 再把当前仍失败的问题标为 format/formatLlm，供 collectCorrectionBlocks 使用。
 */
async function auditExistingRowsFormat({ rows, settings, judgeModel, tokens, log, stop, signal }) {
  runFormatCheck(rows);
  const ruleRejected = rows.filter((r) => r.formatCheck && r.formatCheck.ok === false).length;
  const llmEnabled = settings.pipeline.formatCheck?.enabled !== false;
  const result = { ruleRejected, llmChecked: 0, llmFlagged: 0, llmError: "", ruleOnly: !llmEnabled };
  if (!llmEnabled) {
    result.llmError = "formatCheck.enabled=false（仅规则式）";
  } else if (!judgeModel || !judgeModel.endpoint) {
    result.llmError = "judge 模型未配置接口（仅规则式）";
  } else if (judgeModel.provider && judgeModel.provider !== "local" && !judgeModel.apiKey) {
    result.llmError = "judge 模型 apiKey 为空（仅规则式）";
  } else {
    const fmtBatch = Math.max(2, Math.min(200, Number(settings.pipeline.formatCheck?.batchSize) || 16));
    let lastError = "";
    for (const batch of batchesOf(rows, fmtBatch)) {
      if (stop.stopped) break;
      const payload = batch.map((q, i) => ({ index: i + 1, question: q.question, turn: q.turn === 2 ? 2 : 1 }));
      try {
        const out = await chatCompletion(
          judgeModel,
          fillTemplate(FORMAT_CHECK_PROMPT, { questions: JSON.stringify(payload, null, 1) }),
          { timeoutMs: 180000, signal, tokens, stage: "自查纠错预检(格式)" }
        );
        const verdicts = extractJson(out);
        if (!Array.isArray(verdicts)) throw new Error("输出不是 JSON 数组");
        batch.forEach((q, i) => {
          const v = verdicts.find((x) => x && (x.index === i + 1 || x.question === q.question));
          if (!v) return;
          q.formatLlm = {
            keep: v.keep !== false,
            issue: String(v.issue || "").slice(0, 120),
            reason: String(v.reason || "").slice(0, 200),
          };
          if (q.formatLlm.keep === false) result.llmFlagged++;
        });
        result.llmChecked += batch.length;
      } catch (e) {
        lastError = e.message;
        if (!stop.stopped) log(`  自查纠错预检(LLM)批次失败：${e.message}`);
      }
    }
    if (lastError) result.llmError = lastError;
    if (!result.llmChecked && !result.llmError) result.llmError = "LLM 预检未返回结果";
  }
  // 只刷新 format/formatLlm 两类剔除；Q 检查、重合度等其他剔除保持原状。
  for (const r of rows) {
    const fmtFail = r.formatCheck && r.formatCheck.ok === false;
    const llmFail = r.formatLlm && r.formatLlm.keep === false;
    if (fmtFail) {
      r.excluded = true;
      r.excludedBy = "format";
    } else if (llmFail) {
      r.excluded = true;
      r.excludedBy = "formatLlm";
    } else if (r.excludedBy === "format" || r.excludedBy === "formatLlm") {
      r.excluded = false;
      r.excludedBy = null;
    }
  }
  return result;
}

function localCallMaxTokens(qModel, n) {
  return Math.max(Number(qModel && qModel.maxTokens) || 2048, Math.ceil(n * 140 + 500));
}

/**
 * 对已有 rows 执行一次自查修正；原地修改 rows/tokens/tokensByChunk，返回报告数据。
 * 依赖通过参数传入，避免与 pipeline 内的自动修正逻辑分叉。
 */
async function runSelfCorrectionOnRows({
  rows,
  chunks,
  settings,
  paths,
  stem,
  tpl,
  lang,
  qModel,
  judgeModel,
  tokens,
  tokensByChunk,
  promptAudit,
  log = () => {},
  stop = { stopped: false },
  signal,
  appendToChunk = true,
  precheck = null,
}) {
  const before = summarizeRows(rows);
  const blocks = collectCorrectionBlocks(rows);
  const blockResults = [];
  const fmtLlmOn = settings.pipeline.formatCheck?.enabled !== false && judgeModel && judgeModel.endpoint;
  const fmtBatch = Math.max(2, Math.min(200, Number(settings.pipeline.formatCheck?.batchSize) || 16));
  log(`自查纠错：格式自查拒绝 ${before.selfCheckRejected} 问，涉及 ${blocks.length} 个 chunk+GA 块${blocks.length ? "，开始整块重跑" : ""}`);

  const recordPrompt = ({ chunk, mode, gas, chars, want, premiseChars = 0, prompt }) => {
    if (!promptAudit) return;
    promptAudit.instances = promptAudit.instances || [];
    promptAudit.samples = promptAudit.samples || [];
    promptAudit.instances.push({ chunkIndex: chunk.index, mode, gas: gas || [], chars, want, premiseChars, md5: md5(prompt) });
    const key = `self-correct:${(gas || []).join("+")}`;
    if (!promptAudit.samples.some((s) => s.key === key)) promptAudit.samples.push({ key, chunkIndex: chunk.index, prompt });
  };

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
    const body = String(chunk.content || "").trim();
    const preamble = chunk.premise ? contextPreambleBlock(chunk.premise, lang) : "";
    const content = questionChunkContent(body, chunk.premise, appendToChunk);
    const prompt = buildQuestionPrompt({ tpl, lang, pair, content: body, want: result.want, contextPreamble: preamble, roleGuide: "" });
    recordPrompt({ chunk, mode: "self-correct", gas: [pair.name], chars: body.length, want: result.want, premiseChars: preamble.length, prompt });
    const corrTok = newTokenStats();
    let parsed = null;
    let genUsage = null;
    for (let attempt = 1; attempt <= 2 && !parsed; attempt++) {
      try {
        const out = await chatCompletion({ ...qModel, maxTokens: localCallMaxTokens(qModel, result.want) }, prompt, {
          timeoutMs: 600000,
          signal,
          tokens,
          stage: `自查纠错生成(块${chunk.index}:${pair.name})`,
          onUsage: (u, fr) => {
            genUsage = u;
            recordUsage(corrTok, `自查纠错生成(块${chunk.index}:${pair.name})`, u, fr);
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
      result.tokens = { calls: corrTok.calls, totalTokens: corrTok.totalTokens };
      blockResults.push(result);
      continue;
    }
    const newQs = [];
    for (const it of genItems) {
      const ev = autoEvidence(it.question, body);
      const seq = newQs.length + 1;
      newQs.push({
        question: it.question,
        label: "",
        gaPair: pair.name,
        track: pair.track || "non-math",
        turn: 1,
        tempId: `sc${chunk.index}-${pair.name}-${seq}`,
        parentTemp: null,
        chunkIndex: chunk.index,
        chunkName: chunk.summary || `${stem}-chunk-${chunk.index}`,
        chunkContent: content,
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
              stage: `自查纠错复核(块${chunk.index}:${pair.name})`,
              onUsage: (u, fr) => recordUsage(corrTok, `自查纠错复核(块${chunk.index}:${pair.name})`, u, fr),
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
          if (!stop.stopped) log(`  自查纠错复核失败（块${chunk.index}:${pair.name}，保留重跑结果）：${e.message}`);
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
    result.tokens = { calls: corrTok.calls, totalTokens: corrTok.totalTokens };
    result.newFailures = newRows
      .filter((r) => r.excludedBy === "format" || r.excludedBy === "formatLlm")
      .map((r) => ({
        question: r.question,
        excludedBy: r.excludedBy,
        reason: r.excludedBy === "format" ? (r.formatCheck.hits || []).join("；") : `${r.formatLlm.issue || ""}${r.formatLlm.reason ? ` ${r.formatLlm.reason}` : ""}`.trim(),
      }));
    result.note = `整块替换（旧 ${oldRows.length} 问，含旧追问；新 ${newRows.length} 问）`;
    blockResults.push(result);
    log(`  自查纠错块 ${chunk.index}/${pair.name}：旧 ${oldRows.length} 问 → 新 ${newRows.length} 问（保留 ${result.newKept}，剔除 ${result.newExcluded}）`);
  }

  const after = summarizeRows(rows);
  const data = {
    stem,
    createdAt: nowIso(),
    enabled: true,
    generationModel: qModel.modelName || qModel.modelId || "",
    judgeModel: judgeModel?.modelName || judgeModel?.modelId || "",
    generationPromptMd5: md5(tpl),
    formatPromptMd5: md5(FORMAT_CHECK_PROMPT),
    formatPrompt: FORMAT_CHECK_PROMPT,
    before,
    after,
    blocks: blockResults,
    precheck,
  };
  try {
    fs.writeFileSync(paths.correction, correctionMarkdown(data), "utf8");
  } catch (e) {
    log(`自查纠错报告写出失败（不影响问题产物）：${e.message}`);
  }
  log(`自查纠错汇总：${before.selfCheckRejected} 问被格式自查拒绝，重跑 ${blockResults.filter((b) => b.status === "replaced").length}/${blockResults.length} 块；保留 ${before.kept} → ${after.kept}，剔除 ${before.excluded} → ${after.excluded}`);
  return data;
}

/** 读取已有 stats 的 tokens（保留原生成消耗），没有则新建 */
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

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * 独立执行一次自查纠错。
 * @param {Object} p
 * @param {string} p.inputPath -chunks.jsonl
 * @param {string} p.outDir 结果目录（通常为最新结果）
 * @param {Object} p.settings
 * @param {Function} [p.log]
 * @param {Object} [p.stop] {stopped}
 * @param {AbortSignal} [p.signal]
 */
async function runStandaloneCorrection({ inputPath, outDir, settings, log = () => {}, stop = { stopped: false }, signal }) {
  const { stem: parsedStem, chunkRows: chunks, profile } = loadChunksInput(inputPath, log);
  const stem = parsedStem;
  const paths = outputPaths(outDir, stem);
  let rows = loadQuestionsFile(paths.qAll);
  if (!rows.length) rows = loadQuestionsFile(paths.q);
  if (!rows.length) throw new Error(`未找到问题生成记录：${paths.qAll} / ${paths.q}`);
  const { lang, tpl } = questionTemplateFor(settings);
  const qModel = settings.models[settings.pipeline.questionGen.modelKey || "primary"];
  const judgeModel = settings.models[settings.pipeline.questionCheck.modelKey || "judge"] || settings.models.judge;
  if (!qModel) throw new Error(`问题生成模型缺失：models.${settings.pipeline.questionGen.modelKey || "primary"}`);
  const tokens = loadExistingTokens(paths);
  const tokensByChunk = tokens.byChunk || (tokens.byChunk = {});
  const oldStats = readJson(paths.stats, null);
  const before = summarizeRows(rows);
  const precheck = await auditExistingRowsFormat({
    rows,
    settings,
    judgeModel,
    tokens,
    log,
    stop,
    signal,
  });
  const promptAudit = {
    stages: {
      knowledgeAnalysis: KNOWLEDGE_ANALYSIS_PROMPT_EN,
      perspectivePlanning: PERSPECTIVE_PLANNING_PROMPT_EN,
      knowledgeGeneration: KNOWLEDGE_QUESTION_PROMPT_EN,
    },
    instances: [],
    samples: [],
  };
  const appendToChunk = settings.taskConfig?.derivationContext?.appendToChunk !== false;
  const started = Date.now();
  const data = await runSelfCorrectionOnRows({
    rows,
    chunks,
    settings,
    paths,
    stem,
    tpl,
    lang,
    qModel,
    judgeModel,
    tokens,
    tokensByChunk,
    promptAudit,
    log,
    stop,
    signal,
    appendToChunk,
    precheck,
  });

  const keptRows = rows.filter((r) => !r.excluded);
  const allGas = [...new Set(rows.map((r) => r.gaPair || r.perspective).filter(Boolean))];
  const fullStats = buildStats({ questions: rows, gaPairNames: allGas, sampleSummary: oldStats?.stats?.sampleCheck || null });
  fullStats.tokens = { ...tokens, byStage: { ...tokens.byStage }, byChunk: tokensByChunk };
  const writeJsonl = (file, list) => fs.writeFileSync(file, list.map((r) => JSON.stringify(r)).join("\n") + (list.length ? "\n" : ""), "utf8");
  writeStatusFile(paths.status, rows, fullStats.tokens);
  writeJsonl(paths.qAll, rows);
  writeJsonl(paths.q, keptRows);
  fs.writeFileSync(paths.stats, JSON.stringify({ stem, createdAt: nowIso(), stats: fullStats }, null, 2), "utf8");
  writeReviewFile(paths, { stem, inputPath, chunks, questions: rows, gaPairs: allGas, stats: fullStats });

  const durationSec = Math.round((Date.now() - started) / 1000);
  try {
    const auditData = buildAuditData({
      stem,
      inputPath,
      outDir,
      createdAt: nowIso(),
      durationSec,
      lang,
      flow: "factual",
      settings,
      chunks,
      rows,
      stats: fullStats,
      tokens: fullStats.tokens,
      promptAudit,
    });
    writeAuditFiles(paths, auditData);
  } catch (e) {
    log(`审计报告重写失败（不影响自查纠错结果）：${e.message}`);
  }

  const oldMeta = readJson(paths.meta, {});
  const meta = {
    ...oldMeta,
    tool: oldMeta.tool || "chunks-q",
    stem,
    input: inputPath,
    outDir,
    correctedAt: nowIso(),
    language: lang,
    flow: "factual",
    tokens: fullStats.tokens,
    counts: {
      stem,
      chunks: chunks.length,
      questions: rows.length,
      kept: keptRows.length,
      excluded: rows.length - keptRows.length,
      byGa: Object.fromEntries([...new Set(keptRows.map((r) => r.gaPair))].map((g) => [g, keptRows.filter((r) => r.gaPair === g).length])),
    },
    files: {
      ...(oldMeta.files || {}),
      questions: path.basename(paths.q),
      questionsAll: path.basename(paths.qAll),
      refs: path.basename(paths.refs),
      review: path.basename(paths.review),
      stats: path.basename(paths.stats),
      audit: path.basename(paths.audit),
      auditJson: path.basename(paths.auditJson),
      correction: path.basename(paths.correction),
      status: path.basename(paths.status),
    },
    selfCorrect: { before: data.before, after: data.after, blocks: data.blocks.length },
    correctionReport: path.basename(paths.correction),
    docProfile: oldMeta.docProfile || profile,
  };
  fs.writeFileSync(paths.meta, JSON.stringify(meta, null, 2), "utf8");
  return {
    ok: true,
    outDir,
    stem,
    correctionPath: paths.correction,
    statusPath: paths.status,
    before: data.before,
    after: data.after,
    blocks: data.blocks,
    totalQuestions: rows.length,
    keptQuestions: keptRows.length,
    durationSec,
  };
}

module.exports = { runSelfCorrectionOnRows, runStandaloneCorrection, auditExistingRowsFormat };
