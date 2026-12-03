"use strict";

/**
 * 问题生成审计报告（<stem>-q-audit.md / <stem>-q-audit.json）：
 * 把一次运行的「提示词 → 所有问题 → 每道检查的判定 → 最终保留/剔除」完整留痕，
 * 供人工抽查与提示词迭代对比。结构参考 qa-r 的简单测试报告：
 * - 知识驱动管线三阶段提示词（Stage 1 知识提取 / Stage 2 视角规划 / Stage 3 问题生成）+ 实例化记录；
 * - 逐块知识清单与视角规划（Stage 1/2 中间产物）；
 * - 重合度自查提示词（块内 + 跨块模板 + 示例实例；可选阶段/手动复核）；
 * - 全部生成问题（含被剔除的追问）与逐项检查结果、人工审阅状态；
 * - 每问的最终判定链与原因。
 *
 * 产物为纯英文正文 + 中文判定标签（与 -q-review.md 的混合风格一致）；不写入 API Key。
 */

const crypto = require("crypto");
const fs = require("fs");
const {
  OVERLAP_PROMPT,
  OVERLAP_GLOBAL_PROMPT,
  FORMAT_CHECK_PROMPT,
  QCHECK_PROMPT,
  SAMPLE_COMPARE_PROMPT,
  FOLLOWUP_PROMPT,
  fillTemplate,
} = require("./prompts");
const { fenceFor } = require("./review");

const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex");
const num = (v) => (v === null || v === undefined || v === "" ? "—" : Number(v).toLocaleString("en-US"));

const EXCLUSION_LABELS = {
  format: "格式（规则）",
  formatLlm: "格式（LLM）",
  overlap: "块内重合度",
  overlapGlobal: "跨块重合度",
  qCheck: "Q 检查",
  orphan: "孤儿追问",
  manual: "人工审阅拒绝",
};

function exclusionLabel(q) {
  if (!q || !q.excluded) return "保留";
  return EXCLUSION_LABELS[q.excludedBy] || q.excludedBy || "未知检查";
}

/** 统一格式的判定链（详细但可读）；q 为 toQuestionRow 之后的行 */
function decisionSteps(q, settings, rowsById) {
  const steps = [];
  const qo = settings.pipeline?.qOverlap || {};
  const overlapThreshold = Math.max(10, Math.min(100, Number(qo.threshold) || 70));
  const qc = settings.pipeline?.questionCheck || {};
  const qcThreshold = Number(qc.threshold) || 4;

  // 1) 规则式格式自查（零 LLM）
  const fmt = q.formatCheck;
  if (!fmt) {
    steps.push({ gate: "格式自查（规则）", verdict: "未执行", detail: "本次运行未写入 formatCheck（旧产物/阶段未运行）" });
  } else if (fmt.ok === false) {
    steps.push({ gate: "格式自查（规则）", verdict: "剔除", detail: `命中来源指向表述：${(fmt.hits || []).join("；") || "—"}` });
  } else {
    steps.push({ gate: "格式自查（规则）", verdict: "通过", detail: "未命中来源指向/元信息模式" });
  }

  // 2) LLM 格式自查
  const fl = q.formatLlm;
  if (!fl) {
    steps.push({ gate: "格式自查（LLM）", verdict: "未执行", detail: "阶段关闭、judge 未配置接口，或批次失败（失败时保留）" });
  } else if (fl.keep === false) {
    steps.push({
      gate: "格式自查（LLM）",
      verdict: "剔除",
      detail: `问题不能脱离来源文本独立成立${fl.issue ? ` · issue: ${fl.issue}` : ""}${fl.reason ? ` · ${fl.reason}` : ""}`,
    });
  } else {
    steps.push({ gate: "格式自查（LLM）", verdict: "通过", detail: "可脱离来源文本独立成立" });
  }

  // 3) 块内重合度
  const ov = q.qOverlap;
  if (!ov) {
    steps.push({ gate: "块内重合度自查", verdict: "未执行", detail: "阶段关闭、块内不足 2 问，或调用失败（失败时保留）" });
  } else {
    steps.push({
      gate: "块内重合度自查",
      verdict: ov.keep === false ? "剔除" : "通过",
      detail: `overlap ${ov.overlap}%（阈值 ${overlapThreshold}%）${ov.dupOf != null ? ` · 最相似问题 #${ov.dupOf}` : ""}${ov.reason ? ` · ${ov.reason}` : ""}${ov.keep === false ? " · 判定为方向重复" : ""}`,
    });
  }

  // 4) 跨块重合度
  const ovg = q.qOverlapGlobal;
  if (!ovg) {
    steps.push({ gate: "跨块重合度自查", verdict: "未执行", detail: "全局轮次关闭、问题不足 2 条，或调用失败（失败时保留）" });
  } else {
    steps.push({
      gate: "跨块重合度自查",
      verdict: ovg.keep === false ? "剔除" : "通过",
      detail: `overlap ${ovg.overlap}%（阈值 ${overlapThreshold}%）${ovg.dupOfChunk != null ? ` · 雷同来源块 ${ovg.dupOfChunk}` : ""}${ovg.reason ? ` · ${ovg.reason}` : ""}${ovg.keep === false ? " · 判定为跨块方向重复" : ""}`,
    });
  }

  // 5) Q 检查
  if (!q.qCheck) {
    steps.push({ gate: "Q 检查", verdict: "未执行", detail: "阶段关闭、judge 未配置接口，或批次失败（失败时保留）" });
  } else {
    steps.push({
      gate: "Q 检查",
      verdict: q.qCheck.keep === false ? "剔除" : "通过",
      detail: `score ${q.qCheck.score}/5（阈值 ${qcThreshold}）${q.qCheck.reason ? ` · ${q.qCheck.reason}` : ""}`,
    });
  }

  // 6) 抽样对比（只记录，不直接剔除）
  if (q.sampleCheck) {
    steps.push({
      gate: "抽样对比检查",
      verdict: q.sampleCheck.covered === false ? "已记录（未覆盖）" : "已记录",
      detail: `score ${q.sampleCheck.score}/5 · ${q.sampleCheck.covered === true ? "覆盖参考问题" : q.sampleCheck.covered === false ? "未覆盖参考问题" : "覆盖状态未知"}${q.sampleCheck.reason ? ` · ${q.sampleCheck.reason}` : ""}（仅记录，不直接剔除）`,
    });
  } else {
    steps.push({ gate: "抽样对比检查", verdict: "未抽中/未执行", detail: "该块未被抽样，或阶段关闭/失败" });
  }

  // 7) 人工审阅（Stage 4；生成后默认闸门）
  if (q.manualReview === "rejected") {
    steps.push({ gate: "人工审阅（Stage 4）", verdict: "剔除", detail: "人工审阅拒绝该问题" });
  } else if (q.manualReview === "accepted") {
    steps.push({ gate: "人工审阅（Stage 4）", verdict: "通过", detail: "人工审阅接受（覆盖自动剔除标记）" });
  } else if (q.manualReview === "edited") {
    steps.push({ gate: "人工审阅（Stage 4）", verdict: "通过", detail: "人工编辑后接受" });
  } else {
    steps.push({ gate: "人工审阅（Stage 4）", verdict: "未执行", detail: "尚未人工审阅（工作流停在 awaiting_manual_review 时为正常状态）" });
  }

  // 8) 追问父问题（如有）
  if (q.followTo) {
    const parent = rowsById.get(q.followTo);
    if (!parent) {
      steps.push({ gate: "追问父问题", verdict: "父问题不存在", detail: `followTo=${q.followTo}` });
    } else if (parent.excluded) {
      steps.push({ gate: "追问父问题", verdict: "父问题已剔除", detail: `${parent.id} 被「${exclusionLabel(parent)}」剔除，追问失去上下文` });
    } else {
      steps.push({ gate: "追问父问题", verdict: "父问题保留", detail: parent.id });
    }
  }

  // 9) 最终判定（与 pipeline 的剔除优先级一致）
  steps.push({
    gate: "最终判定",
    verdict: q.excluded ? "剔除" : "保留",
    detail: q.excluded
      ? `由「${exclusionLabel(q)}」剔除；完整问题仍保留在 -q-all.jsonl 与审计报告中`
      : "通过（或未被任何剔除条件命中）；写入 -q.jsonl",
  });
  return steps;
}

function modelSummary(settings) {
  const out = {};
  for (const [key, m] of Object.entries(settings.models || {})) {
    if (!m || typeof m !== "object") continue;
    out[key] = {
      name: m.modelName || m.name || "",
      modelId: m.modelId || "",
      endpoint: m.endpoint || "",
      temperature: m.temperature ?? null,
      maxTokens: m.maxTokens ?? null,
    };
  }
  return out;
}

function settingsSummary(settings) {
  const t = settings.taskConfig || {};
  const p = settings.pipeline || {};
  return {
    language: settings.language || "en",
    knowledgePointLength: t.knowledgePointLength ?? 2000,
    derivationContext: t.derivationContext || {},
    perspectives: (settings.perspectives || []).map((g) => ({
      name: g.name,
      enabled: g.enabled !== false,
      prompt: g.prompt || "",
    })),
    pipeline: {
      questionGen: p.questionGen || {},
      qOverlap: p.qOverlap || {},
      questionCheck: p.questionCheck || {},
      formatCheck: p.formatCheck || {},
      sampleCheck: p.sampleCheck || {},
      multiTurn: p.multiTurn || {},
      selfCorrect: p.selfCorrect || {},
    },
  };
}

/** 构造审计数据（Markdown 与 JSON 共用） */
function buildAuditData({ stem, inputPath, outDir, createdAt, durationSec, lang, flow, settings, chunks, rows, stats, tokens, promptAudit, knowledgeRows }) {
  const rowsById = new Map(rows.map((r) => [r.id, r]));
  const questions = rows.map((q) => {
    const steps = decisionSteps(q, settings, rowsById);
    return {
      id: q.id,
      gaPair: q.gaPair,
      perspective: q.perspective || q.gaPair,
      knowledgeTargets: Array.isArray(q.knowledgeTargets) ? q.knowledgeTargets : [],
      manualReview: q.manualReview || null,
      track: q.track,
      turn: q.turn,
      followTo: q.followTo,
      followKind: q.followKind,
      series: q.series,
      seriesTurn: q.seriesTurn,
      chunkIndex: q.chunkIndex,
      chunkName: q.chunkName,
      question: q.question,
      evidence: q.evidence || null,
      qCheck: q.qCheck || null,
      qOverlap: q.qOverlap || null,
      qOverlapGlobal: q.qOverlapGlobal || null,
      formatCheck: q.formatCheck || null,
      formatLlm: q.formatLlm || null,
      sampleCheck: q.sampleCheck || null,
      tokens: q.tokens || null,
      excluded: !!q.excluded,
      excludedBy: q.excludedBy || null,
      final: {
        verdict: q.excluded ? "excluded" : "kept",
        label: exclusionLabel(q),
        reason: q.excluded ? `由「${exclusionLabel(q)}」剔除` : "通过检查/未被剔除",
      },
      decision: steps,
    };
  });

  const byExcludedBy = {};
  for (const q of questions) {
    if (!q.excluded) continue;
    const k = q.excludedBy || "unknown";
    byExcludedBy[k] = (byExcludedBy[k] || 0) + 1;
  }
  const byChunk = {};
  for (const c of chunks) byChunk[c.index] = { generated: 0, kept: 0, excluded: 0 };
  for (const q of questions) {
    const b = (byChunk[q.chunkIndex] = byChunk[q.chunkIndex] || { generated: 0, kept: 0, excluded: 0 });
    b.generated++;
    if (q.excluded) b.excluded++;
    else b.kept++;
  }

  const qo = settings.pipeline?.qOverlap || {};
  const overlapThreshold = Math.max(10, Math.min(100, Number(qo.threshold) || 70));
  const overlapEnabled = qo.enabled !== false;
  const overlapGlobal = qo.global !== false;
  const overlapModel = (settings.models || {})[qo.modelKey || "primary"] || {};

  // 实际重合度提示词示例：优先用首块实际生成的问题实例化；无问题则用审计示例。
  const firstChunkWithQ = chunks.find((c) => questions.some((q) => q.chunkIndex === c.index && q.turn === 1)) || chunks[0] || { index: 1, summary: "(no chunk)" };
  const firstQs = questions.filter((q) => q.chunkIndex === firstChunkWithQ.index).slice(0, 12);
  const withinPayload = (firstQs.length ? firstQs : questions).slice(0, 12).map((q, i) => ({
    index: i + 1,
    question: q.question,
    ga: q.gaPair,
    track: q.track,
  }));
  const gBatchSize = Math.max(2, Math.min(200, Number(qo.globalBatchSize) || 30));
  const globalPayload = (questions.length ? questions : []).slice(0, gBatchSize).map((q, i) => ({
    index: i + 1,
    question: q.question,
    ga: q.gaPair,
    track: q.track,
    chunk: q.chunkIndex,
  }));
  const withinOverlapPrompt = fillTemplate(OVERLAP_PROMPT, { questions: JSON.stringify(withinPayload, null, 1), threshold: overlapThreshold });
  const globalOverlapPrompt = fillTemplate(OVERLAP_GLOBAL_PROMPT, { questions: JSON.stringify(globalPayload, null, 1), threshold: overlapThreshold });

  return {
    stem,
    inputPath,
    outDir,
    createdAt: createdAt || new Date().toISOString(),
    durationSec: durationSec ?? null,
    language: lang,
    flow,
    models: modelSummary(settings),
    settings: settingsSummary(settings),
    prompts: {
      generation: {
        // 知识驱动管线三阶段模板（单一事实源：prompts.js；与运行时执行一致）
        stages: {
          knowledgeAnalysis: { template: promptAudit?.stages?.knowledgeAnalysis || "", md5: md5(promptAudit?.stages?.knowledgeAnalysis || "") },
          individualAssessment: { template: promptAudit?.stages?.individualAssessment || "", md5: md5(promptAudit?.stages?.individualAssessment || "") },
          pairValidation: { template: promptAudit?.stages?.pairValidation || "", md5: md5(promptAudit?.stages?.pairValidation || "") },
          multiValidation: { template: promptAudit?.stages?.multiValidation || "", md5: md5(promptAudit?.stages?.multiValidation || "") },
          individualGeneration: { template: promptAudit?.stages?.individualGeneration || "", md5: md5(promptAudit?.stages?.individualGeneration || "") },
          pairwiseGeneration: { template: promptAudit?.stages?.pairwiseGeneration || "", md5: md5(promptAudit?.stages?.pairwiseGeneration || "") },
          multiGeneration: { template: promptAudit?.stages?.multiGeneration || "", md5: md5(promptAudit?.stages?.multiGeneration || "") },
          // legacy compatibility
          perspectivePlanning: { template: "", md5: md5("") },
          knowledgeGeneration: { template: "", md5: md5("") },
        },
        perspectives: (settings.perspectives || []).map((g) => ({ name: g.name, enabled: g.enabled !== false, prompt: g.prompt || "" })),
        instances: promptAudit?.instances || [],
        samples: promptAudit?.samples || [],
      },
      overlap: {
        enabled: overlapEnabled,
        global: overlapGlobal,
        threshold: overlapThreshold,
        model: overlapModel.modelName || overlapModel.modelId || null,
        batchSize: Math.max(2, Math.min(200, Number(qo.batchSize) || 8)),
        globalBatchSize: gBatchSize,
        withinTemplate: OVERLAP_PROMPT,
        globalTemplate: OVERLAP_GLOBAL_PROMPT,
        withinSamplePrompt: withinOverlapPrompt,
        globalSamplePrompt: globalOverlapPrompt,
      },
      otherChecks: {
        formatCheckTemplate: FORMAT_CHECK_PROMPT,
        qCheckTemplate: QCHECK_PROMPT,
        sampleCompareTemplate: SAMPLE_COMPARE_PROMPT,
        followupTemplate: FOLLOWUP_PROMPT,
      },
    },
    knowledge: (knowledgeRows || []).map((k) => ({
      chunkIndex: k.chunkIndex,
      chunkName: k.chunkName,
      quota: k.quota,
      overview: k.overview || null,
      knowledgePoints: (k.points || []).map((p) => ({
        id: p.id,
        proposition: p.proposition,
        knowledgeType: p.knowledgeType,
        scientificSignificance: p.scientificSignificance,
        generalizability: p.generalizability,
        quantitativeStatus: p.quantitativeStatus,
        independentValue: p.independentValue,
      })),
      relations: k.relations || [],
      plan: k.plan || null,
      assessment: k.assessment || null,
      pairCandidates: k.pairCandidates || [],
      pairVerdicts: k.pairVerdicts || [],
      graph: k.graph || null,
      multiCandidates: k.multiCandidates || [],
      integrationVerdicts: k.integrationVerdicts || [],
      planItems: k.planItems || [],
      excludedTargets: k.excludedTargets || [],
    })),
    chunks: chunks.map((c) => ({
      index: c.index,
      summary: c.summary || "",
      charLen: c.charLen ?? String(c.content || "").length,
      role: c.role || "other",
      skipGen: !!c.skipGen,
      premiseRefs: c.premiseRefs || [],
    })),
    questions,
    summary: {
      generated: questions.length,
      kept: questions.filter((q) => !q.excluded).length,
      excluded: questions.filter((q) => q.excluded).length,
      byGa: stats?.byGa || {},
      byComplexity: stats?.byComplexity || {},
      relationshipStatistics: stats?.relationshipStatistics || null,
      byExcludedBy,
      byChunk,
      manualReview: stats?.manualReview || { accepted: 0, rejected: 0, edited: 0, pending: questions.length },
      knowledgePoints: (knowledgeRows || []).reduce((n, k) => n + (k.points || []).length, 0),
      planItems: (knowledgeRows || []).reduce((n, k) => n + (k.planItems || []).length, 0),
      complexityPlanItems: (knowledgeRows || []).length,
      overlap: {
        checked: questions.filter((q) => q.qOverlap).length,
        flagged: questions.filter((q) => q.qOverlap && q.qOverlap.keep === false).length,
      },
    },
    tokens: tokens || null,
  };
}

function codeBlock(text, lang = "text") {
  const f = fenceFor(text);
  return `${f}${lang}\n${text}\n${f}`;
}

function promptSection(title, text, meta) {
  const lines = [`### ${title}`, ""];
  if (meta) lines.push(meta, "");
  lines.push(codeBlock(text || "(empty)"));
  lines.push("");
  return lines;
}

function auditMarkdown(data) {
  const lines = [];
  const s = data.summary;
  lines.push(`# chunks-q Question-Generation Audit: ${data.stem}`);
  lines.push("");
  lines.push(`- Created: ${data.createdAt}${data.durationSec != null ? ` · duration: ${data.durationSec}s` : ""}`);
  lines.push(`- Input: ${data.inputPath || "(unknown)"}`);
  lines.push(`- Output: ${data.outDir || "(unknown)"}`);
  lines.push(`- Language: ${data.language} · flow: ${data.flow}`);
  const qKey = data.settings?.pipeline?.questionGen?.modelKey || "primary";
  const jKey = data.settings?.pipeline?.questionCheck?.modelKey || "judge";
  const sKey = data.settings?.pipeline?.sampleCheck?.modelKey || jKey;
  lines.push(
    `- Models: generation=${data.models?.[qKey]?.name || "?"} · overlap=${data.prompts.overlap.model || "?"} · judge=${data.models?.[jKey]?.name || "?"} · sample=${data.models?.[sKey]?.name || "?"}`
  );
  lines.push(
    `- Result: ${s.generated} generated · ${s.kept} kept · ${s.excluded} excluded · overlap flagged ${s.overlap.flagged}/${s.overlap.checked}`
  );
  const qcThreshold = data.settings?.pipeline?.questionCheck?.threshold ?? 4;
  const fmtLlmOn = data.settings?.pipeline?.formatCheck?.enabled !== false;
  const sampleN = data.settings?.pipeline?.sampleCheck?.sampleChunks ?? 5;
  lines.push(
    `- Thresholds: overlap ${data.prompts.overlap.threshold}% · Q-check ${qcThreshold} · format LLM ${fmtLlmOn ? "on" : "off"} · sample ${sampleN} chunks`
  );
  lines.push("");

  lines.push("## 1. Summary");
  lines.push("");
  lines.push("### 1.1 Counts by perspective (GA)");
  lines.push("");
  lines.push("| Perspective | Generated | Kept | Excluded | Overlap flagged | Sample mean |");
  lines.push("|---|---|---|---|---|---|");
  const gaNames = Object.keys(s.byGa || {});
  if (gaNames.length) {
    for (const [name, g] of Object.entries(s.byGa)) {
      lines.push(`| ${name} | ${g.generated} | ${g.kept} | ${g.excluded} | ${g.overlapFlagged} | ${g.sampleAvg ?? "—"} |`);
    }
  } else {
    lines.push("| (none) | 0 | 0 | 0 | 0 | — |");
  }
  lines.push("");
  lines.push("### 1.1b Counts by complexity");
  lines.push("");
  lines.push("| Complexity | Generated | Kept | Excluded |");
  lines.push("|---|---|---|---|");
  for (const [name, g] of Object.entries(s.byComplexity || {})) lines.push(`| ${name} | ${g.generated} | ${g.kept} | ${g.excluded} |`);
  lines.push("");
  if (s.relationshipStatistics) {
    const r = s.relationshipStatistics;
    lines.push(`Relationship graph: ${r.candidatePairs} candidate pairs (4N budget) · ${r.llmAcceptedPairs} LLM accepted · ${r.selectedPairs} selected for graph (2N) · ${r.unselectedPairs} over-budget · ${r.rejectedPairs} rejected · ${r.approvedPairQuestions} Level 2 plans · ${r.candidateIntegrationGroups} multi candidates · ${r.approvedIntegrationGroups} approved groups`);
    lines.push("");
  }
  lines.push(`Knowledge points extracted: ${s.knowledgePoints ?? 0} · complexity plans: ${s.complexityPlanItems ?? 0}`);
  if (s.manualReview) {
    lines.push(`Manual review: ${s.manualReview.accepted || 0} accepted · ${s.manualReview.rejected || 0} rejected · ${s.manualReview.edited || 0} edited · ${s.manualReview.pending || 0} pending`);
  }
  lines.push("");
  lines.push("### 1.2 Counts by exclusion reason");
  lines.push("");
  lines.push("| Reason | Count |");
  lines.push("|---|---|");
  const reasons = Object.entries(s.byExcludedBy || {});
  if (reasons.length) {
    for (const [k, v] of reasons) lines.push(`| ${k}（${EXCLUSION_LABELS[k] || k}） | ${v} |`);
  } else {
    lines.push("| (none) | 0 |");
  }
  lines.push("");
  lines.push("### 1.3 Counts by chunk");
  lines.push("");
  lines.push("| Chunk | Summary | Generated | Kept | Excluded |");
  lines.push("|---|---|---|---|---|");
  for (const c of data.chunks) {
    const b = s.byChunk[c.index] || { generated: 0, kept: 0, excluded: 0 };
    lines.push(`| ${c.index} | ${String(c.summary || "").split(" > ").pop().slice(0, 60)} | ${b.generated} | ${b.kept} | ${b.excluded} |`);
  }
  lines.push("");

  lines.push("## 2. Prompts");
  lines.push("");
  lines.push(
    "> 本节记录本次运行使用的提示词快照（知识驱动管线三阶段）。模板保留 `{{...}}` 占位符；实例化记录给出每块的字符数/配额与 md5，便于复现。"
  );
  lines.push("");
  const gen = data.prompts.generation;
  lines.push(...promptSection("2.1 Step 1 — Knowledge analysis template", gen.stages.knowledgeAnalysis.template, `- md5: ${gen.stages.knowledgeAnalysis.md5} · chars: ${gen.stages.knowledgeAnalysis.template.length}`));
  lines.push(...promptSection("2.2 Step 2 — Individual value assessment template", gen.stages.individualAssessment.template, `- md5: ${gen.stages.individualAssessment.md5} · chars: ${gen.stages.individualAssessment.template.length}`));
  lines.push(...promptSection("2.3 Step 4 — Pairwise relationship validation template", gen.stages.pairValidation.template, `- md5: ${gen.stages.pairValidation.md5} · chars: ${gen.stages.pairValidation.template.length}`));
  lines.push(...promptSection("2.4 Step 6 — Multi-knowledge integration validation template", gen.stages.multiValidation.template, `- md5: ${gen.stages.multiValidation.md5} · chars: ${gen.stages.multiValidation.template.length}`));
  lines.push(...promptSection("2.5 Step 7 — Individual question generation template", gen.stages.individualGeneration.template, `- md5: ${gen.stages.individualGeneration.md5} · chars: ${gen.stages.individualGeneration.template.length}`));
  lines.push(...promptSection("2.5b Step 8 — Pairwise question generation template", gen.stages.pairwiseGeneration.template, `- md5: ${gen.stages.pairwiseGeneration.md5} · chars: ${gen.stages.pairwiseGeneration.template.length}`));
  lines.push(...promptSection("2.5c Step 9 — Multi-knowledge question generation template", gen.stages.multiGeneration.template, `- md5: ${gen.stages.multiGeneration.md5} · chars: ${gen.stages.multiGeneration.template.length}`));
  lines.push("### 2.4 Legacy perspective definitions (compatibility only)");
  lines.push("");
  lines.push("| Perspective | Enabled | Instruction |");
  lines.push("|---|---|---|");
  for (const g of gen.perspectives) {
    lines.push(`| ${g.name} | ${g.enabled ? "yes" : "no"} | ${String(g.prompt || "").replace(/\|/g, "\\|").replace(/\n+/g, " ").slice(0, 240)} |`);
  }
  lines.push("");
  lines.push("### 2.5 Prompt instantiation records");
  lines.push("");
  if (gen.instances.length) {
    lines.push("| Chunk | Stage | Chars | Quota | Premise chars | prompt md5 |");
    lines.push("|---|---|---|---|---|---|");
    for (const it of gen.instances) {
      lines.push(`| ${it.chunkIndex} | ${it.stage} | ${num(it.chars)} | ${it.quota ?? "—"} | ${num(it.premiseChars)} | ${it.md5} |`);
    }
  } else {
    lines.push("（无实例化记录；可能全部命中分块缓存，或生成阶段未运行）");
  }
  lines.push("");
  if (gen.samples.length) {
    lines.push("### 2.6 Representative instantiated prompts");
    lines.push("");
    for (const sample of gen.samples) {
      lines.push(`#### ${sample.key}（Chunk ${sample.chunkIndex}）`, "");
      lines.push(codeBlock(sample.prompt));
      lines.push("");
    }
  }
  lines.push("### 2.7 Overlap self-check prompts (qOverlap, optional/manual)");
  lines.push("");
  lines.push(
    `- Enabled: ${data.prompts.overlap.enabled ? "yes" : "no"} · cross-chunk: ${data.prompts.overlap.global ? "yes" : "no"} · threshold: ${data.prompts.overlap.threshold}% · model: ${data.prompts.overlap.model || "?"}`
  );
  lines.push("");
  lines.push(...promptSection("2.7.1 Within-chunk template", data.prompts.overlap.withinTemplate, `- batch size: ${data.prompts.overlap.batchSize}`));
  lines.push(...promptSection("2.7.2 Within-chunk instance (actual first-chunk payload if available)", data.prompts.overlap.withinSamplePrompt, "- 该实例使用本次运行首块（或前若干问）的实际问题；无问题时为空数组。"));
  lines.push(...promptSection("2.7.3 Cross-chunk template", data.prompts.overlap.globalTemplate, `- batch size: ${data.prompts.overlap.globalBatchSize}`));
  lines.push(...promptSection("2.7.4 Cross-chunk instance (actual first batch if available)", data.prompts.overlap.globalSamplePrompt, "- 该实例使用本次运行合并后的前若干问；payload 含 chunk 字段。"));
  lines.push("### 2.8 Other check prompts (for completeness)");
  lines.push("");
  lines.push(...promptSection("2.8.1 Format check (LLM)", data.prompts.otherChecks.formatCheckTemplate, "- 判定问题能否脱离来源文本独立成立。"));
  lines.push(...promptSection("2.8.2 Q check", data.prompts.otherChecks.qCheckTemplate, "- 逐问 1–5 分；低于阈值剔除。"));
  lines.push(...promptSection("2.8.3 Sample comparison", data.prompts.otherChecks.sampleCompareTemplate, "- 抽样块参考问题对比；只记录不直接剔除。"));
  lines.push(...promptSection("2.8.4 Follow-up generation", data.prompts.otherChecks.followupTemplate, "- 多轮追问（数学轨/引用问题成链）。"));

  // Stage 1/2 中间产物：知识清单与视角规划（逐块表格）
  if ((data.knowledge || []).length) {
    lines.push("## 2.9 Knowledge inventory & perspective plan (per chunk)");
    lines.push("");
    for (const k of data.knowledge) {
      lines.push(`### Chunk ${k.chunkIndex} — ${String(k.chunkName || "").split(" > ").pop()} (quota ${k.quota ?? "—"})`);
      lines.push("");
      if (k.overview && (k.overview.mainPurpose || k.overview.scope)) {
        lines.push(`- Purpose: ${k.overview.mainPurpose || "—"}`);
        lines.push(`- Scope: ${k.overview.scope || "—"}`);
        lines.push(`- Topics: ${(k.overview.mainTopics || []).join("; ") || "—"}`);
        lines.push("");
      }
      lines.push("| ID | Proposition | Type | Significance | Generalizability | Quantitative | Independent |");
      lines.push("|---|---|---|---|---|---|---|");
      for (const p of k.knowledgePoints || []) {
        lines.push(`| ${p.id} | ${String(p.proposition || "").replace(/\|/g, "\\|").replace(/\n+/g, " ").slice(0, 160)} | ${p.knowledgeType} | ${p.scientificSignificance} | ${p.generalizability} | ${p.quantitativeStatus} | ${p.independentValue ? "yes" : "no"} |`);
      }
      if ((k.relations || []).length) {
        lines.push("");
        for (const r of k.relations) {
          lines.push(`- Knowledge relation: ${r.source} → ${r.target}（${String(r.relationship || "").replace(/\|/g, "\\|").replace(/\n+/g, " ")}）`);
        }
      }
      lines.push("");
      lines.push("| Plan targets | Candidate perspectives | Recommended |");
      lines.push("|---|---|---|");
      for (const item of k.planItems || []) {
        lines.push(`| ${item.knowledgeTargets.join(", ")} | ${(item.candidatePerspectives || []).map((c) => `${c.perspective}(${c.value})`).join(", ") || "—"} | ${(item.recommendedPerspectives || []).join(", ") || "—"} |`);
      }
      const cp = k.plan || {};
      if (cp.individualAssessments) {
        lines.push("");
        lines.push("### Complexity Relationship Plan");
        lines.push("");
        lines.push("| Target | Individual eligible | Value | Relationship role |");
        lines.push("|---|---|---|---|");
        for (const a of cp.individualAssessments) lines.push(`| ${a.targetId} | ${a.individualQuestionEligible ? "yes" : "no"} | ${a.individualQuestionValue} | ${a.relationshipRole} |`);
        const cs = cp.candidateStatistics || {};
        lines.push(`- Complexity plan: ${cs.pairCandidates || 0} candidate pairs · ${cs.validatedEdges || 0} validated edges · ${cs.multiGroupCandidates || 0} multi candidates · ${cs.approvedGroups || 0} approved groups`);
      }
      if ((k.excludedTargets || []).length) {
        lines.push("");
        lines.push(`Excluded targets: ${(k.excludedTargets || []).map((e) => `${e.knowledgeTarget}（${e.reason}）`).join("; ")}`);
      }
      lines.push("");
    }
  }

  lines.push("## 3. Generated questions and retention decisions");
  lines.push("");
  lines.push("> 每问列出全部检查结果与最终判定链；被剔除的问题仍保留在本报告中，并标注剔除来源。evidence 为可选的程序自动回定位字段（无匹配时显示无证据记录）；提示词不要求模型输出 evidence。");
  lines.push("");
  for (const c of data.chunks) {
    const qs = data.questions.filter((q) => q.chunkIndex === c.index);
    const kRow = (data.knowledge || []).find((k) => k.chunkIndex === c.index);
    lines.push(`### Chunk ${c.index} — ${String(c.summary || "").split(" > ").pop()}`);
    lines.push("");
    lines.push(
      `- ${num(c.charLen)} chars · knowledge points: ${kRow ? (kRow.knowledgePoints || []).length : 0} · premises: ${(c.premiseRefs || []).length} · questions: ${qs.length} (kept ${qs.filter((q) => !q.excluded).length}/${qs.length})${c.skipGen ? " · skip question generation" : ""}`
    );
    lines.push("");
    if (!qs.length) {
      lines.push("（本块未生成问题）", "");
      continue;
    }
    for (const q of qs) {
      lines.push(`#### ${q.id} [${q.complexityLevel ? `L${q.complexityLevel} ${q.complexityType || ""}` : q.perspective || q.gaPair} · ${q.track}${q.turn > 1 ? ` · turn ${q.turn}` : ""}${(q.knowledgeTargets || []).length ? ` · targets: ${q.knowledgeTargets.join(",")}` : ""}${q.manualReview ? ` · review: ${q.manualReview}` : ""}] — ${q.excluded ? "❌ EXCLUDED" : "✔ KEPT"}`);
      lines.push("");
      lines.push(`- **Question**: ${q.question}`);
      if (q.tokens) {
        const n = (v) => Number(v || 0).toLocaleString("en-US");
        lines.push(`- **Tokens**: prompt ${n(q.tokens.promptTokens)} + completion ${n(q.tokens.completionTokens)} = ${n(q.tokens.totalTokens)}${q.tokens.calls ? ` (${q.tokens.calls} calls share)` : ""}`);
      }
      const ev = q.evidence || {};
      lines.push(`- **Evidence**（${ev.quote ? (ev.auto ? "auto-located" : "model-provided (legacy)") : "no evidence"}${ev.id ? ` · ${ev.id}` : ""}）:`);
      if (ev.quote) {
        for (const line of String(ev.quote).split("\n")) lines.push(`  > ${line}`);
      } else {
        lines.push("  > （无证据记录）");
      }
      lines.push("");
      lines.push("- **Decision chain**:");
      q.decision.forEach((step, i) => {
        lines.push(`  ${i + 1}. ${step.gate} → **${step.verdict}**${step.detail ? `：${step.detail}` : ""}`);
      });
      lines.push("");
      lines.push(`- **Final**: ${q.excluded ? `剔除（${q.final.label}）` : "保留"} — ${q.final.reason}`);
      lines.push("");
    }
  }

  lines.push("## 4. Token usage");
  lines.push("");
  if (data.tokens) {
    lines.push(
      `- Total: ${num(data.tokens.calls)} calls · prompt ${num(data.tokens.promptTokens)} + completion ${num(data.tokens.completionTokens)} = ${num(data.tokens.totalTokens)} tokens${data.tokens.missingUsage ? ` · ${data.tokens.missingUsage} calls missing usage` : ""}`
    );
    lines.push("");
    const byStage = data.tokens.byStage || {};
    if (Object.keys(byStage).length) {
      lines.push("| Stage | Calls | Prompt | Completion | Total |");
      lines.push("|---|---|---|---|---|");
      for (const [k, v] of Object.entries(byStage)) {
        lines.push(`| ${k} | ${v.calls} | ${num(v.promptTokens)} | ${num(v.completionTokens)} | ${num(v.totalTokens)} |`);
      }
      lines.push("");
    }
    const byChunk = data.tokens.byChunk || {};
    if (Object.keys(byChunk).length) {
      lines.push("| Chunk | Calls | Prompt | Completion | Total |");
      lines.push("|---|---|---|---|---|");
      for (const [k, v] of Object.entries(byChunk)) {
        lines.push(`| ${k} | ${v.calls ?? "—"} | ${num(v.promptTokens)} | ${num(v.completionTokens)} | ${num(v.totalTokens)} |`);
      }
      lines.push("");
    }
  } else {
    lines.push("（无 token 记录）");
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

/** 写审计文件（Markdown + JSON） */
function writeAuditFiles(paths, data) {
  fs.writeFileSync(paths.audit, auditMarkdown(data), "utf8");
  fs.writeFileSync(paths.auditJson, JSON.stringify(data, null, 2), "utf8");
}

module.exports = {
  buildAuditData,
  auditMarkdown,
  writeAuditFiles,
  decisionSteps,
  exclusionLabel,
  EXCLUSION_LABELS,
};
