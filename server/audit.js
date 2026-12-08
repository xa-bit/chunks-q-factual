"use strict";

/**
 * 生成审计报告（<run>-q-audit.md / .json，下游问题生成版）：
 * 回答——问题来自哪个知识点/知识群、为何创建该生成计划、用了哪些教材与 chunks、
 * 传给模型的上下文（是否截断）、为何保留/剔除、是否因上下文缺失跳过。
 */

const crypto = require("crypto");
const fs = require("fs");
const { fenceFor } = require("./review");

const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex");
const num = (v) => (v === null || v === undefined || v === "" ? "—" : Number(v).toLocaleString("en-US"));

const EXCLUSION_LABELS = {
  format: "格式（规则）",
  formatLlm: "格式（LLM）",
  overlapGlobal: "重合度",
  qCheck: "Q 检查",
  orphan: "孤儿追问",
  manual: "人工审阅拒绝",
};

function exclusionLabel(q) {
  if (!q || !q.excluded) return "保留";
  return EXCLUSION_LABELS[q.excludedBy] || q.excludedBy || "未知检查";
}

function decisionSteps(q) {
  const steps = [];
  const fmt = q.formatCheck;
  steps.push(!fmt
    ? { gate: "格式自查（规则）", verdict: "未执行", detail: "未写入 formatCheck" }
    : fmt.ok === false
      ? { gate: "格式自查（规则）", verdict: "剔除", detail: `命中来源指向表述：${(fmt.hits || []).join("；") || "—"}` }
      : { gate: "格式自查（规则）", verdict: "通过", detail: "未命中来源指向/元信息模式" });
  const fl = q.formatLlm;
  steps.push(!fl
    ? { gate: "格式自查（LLM）", verdict: "未执行", detail: "阶段关闭或 judge 未配置" }
    : fl.keep === false
      ? { gate: "格式自查（LLM）", verdict: "剔除", detail: `不能脱离来源文本独立成立${fl.issue ? ` · ${fl.issue}` : ""}${fl.reason ? ` · ${fl.reason}` : ""}` }
      : { gate: "格式自查（LLM）", verdict: "通过", detail: "可独立成立" });
  const ov = q.qOverlapGlobal || q.qOverlap;
  steps.push(!ov
    ? { gate: "重合度自查", verdict: "未执行", detail: "默认关闭（手动复核可用）" }
    : { gate: "重合度自查", verdict: ov.keep === false ? "剔除" : "通过", detail: `overlap ${ov.overlap}%${ov.reason ? ` · ${ov.reason}` : ""}` });
  const qc = q.qCheck;
  steps.push(!qc
    ? { gate: "Q 检查", verdict: "未执行", detail: "阶段关闭或 judge 未配置" }
    : { gate: "Q 检查", verdict: qc.keep === false ? "剔除" : "通过", detail: `score ${qc.score}/5${qc.reason ? ` · ${qc.reason}` : ""}` });
  if (q.manualReview === "rejected") steps.push({ gate: "人工审阅", verdict: "剔除", detail: "人工拒绝" });
  else if (q.manualReview === "accepted") steps.push({ gate: "人工审阅", verdict: "通过", detail: "人工接受（覆盖自动剔除）" });
  else if (q.manualReview === "edited") steps.push({ gate: "人工审阅", verdict: "通过", detail: "人工编辑后接受" });
  else steps.push({ gate: "人工审阅", verdict: "未执行", detail: "工作流处于 awaiting_manual_review 时为正常状态" });
  steps.push({
    gate: "最终判定",
    verdict: q.excluded ? "剔除" : "保留",
    detail: q.excluded ? `由「${exclusionLabel(q)}」剔除${q.exclusionReason ? `：${q.exclusionReason}` : ""}；完整问题保留在 -q-all.jsonl` : "写入 -q.jsonl",
  });
  return steps;
}

function buildAuditData({ run, mode, inputPaths, groupsPath, outDir, createdAt, durationSec, settings, rows, stats, tokens, promptAudit, planRecords, contextFailures, inputSummary, promptMd5s }) {
  const questions = (rows || []).map((q) => ({
    id: q.id,
    question: q.question,
    generationType: q.generationType,
    scope: q.scope,
    planId: q.planId,
    groupId: q.groupId || null,
    knowledgeTargets: q.knowledgeTargets || [],
    documentIds: q.documentIds || [],
    chunkRefs: q.chunkRefs || [],
    manualReview: q.manualReview || null,
    track: q.track,
    turn: q.turn,
    evidence: q.evidence || null,
    qCheck: q.qCheck || null,
    qOverlap: q.qOverlapGlobal || q.qOverlap || null,
    formatCheck: q.formatCheck || null,
    formatLlm: q.formatLlm || null,
    tokens: q.tokens || null,
    excluded: !!q.excluded,
    excludedBy: q.excludedBy || null,
    exclusionReason: q.exclusionReason || null,
    final: { verdict: q.excluded ? "excluded" : "kept", label: exclusionLabel(q) },
    decision: decisionSteps(q),
  }));
  const byExcludedBy = {};
  for (const q of questions) {
    if (!q.excluded) continue;
    const k = q.excludedBy || "unknown";
    byExcludedBy[k] = (byExcludedBy[k] || 0) + 1;
  }
  return {
    run,
    mode,
    inputPaths: inputPaths || [],
    groupsPath: groupsPath || null,
    outDir,
    createdAt: createdAt || new Date().toISOString(),
    durationSec: durationSec ?? null,
    pipeline: "downstream-qgen",
    settings: {
      questionGen: settings?.pipeline?.questionGen || {},
      questionCheck: settings?.pipeline?.questionCheck || {},
      formatCheck: settings?.pipeline?.formatCheck || {},
      qOverlap: settings?.pipeline?.qOverlap || {},
      context: settings?.taskConfig?.context || {},
    },
    input: inputSummary || null,
    prompts: {
      generationMd5: promptMd5s || {},
      samples: promptAudit?.samples || [],
      instances: promptAudit?.instances || [],
    },
    planRecords: planRecords || [],
    contextFailures: contextFailures || [],
    questions,
    summary: {
      generated: questions.length,
      kept: questions.filter((q) => !q.excluded).length,
      excluded: questions.filter((q) => q.excluded).length,
      byExcludedBy,
      manualReview: stats?.manualReview || null,
      byGenerationType: stats?.byGenerationType || {},
      tokens: tokens || null,
    },
  };
}

function codeBlock(text, lang = "text") {
  const f = fenceFor(text);
  return `${f}${lang}\n${text}\n${f}`;
}

function auditMarkdown(data) {
  const lines = [];
  const s = data.summary;
  lines.push(`# chunks-q-factual Question-Generation Audit: ${data.run}`);
  lines.push("");
  lines.push(`- Created: ${data.createdAt}${data.durationSec != null ? ` · duration: ${data.durationSec}s` : ""}`);
  lines.push(`- Mode: ${data.mode} · pipeline: ${data.pipeline}`);
  lines.push(`- Input chunks: ${(data.inputPaths || []).join(", ")}`);
  if (data.groupsPath) lines.push(`- Knowledge groups: ${data.groupsPath}`);
  lines.push(`- Result: ${s.generated} generated · ${s.kept} kept · ${s.excluded} excluded`);
  lines.push("");
  lines.push("## 1. Summary");
  lines.push("");
  lines.push("| Generation type | Plans | Generated | Kept | Excluded |");
  lines.push("|---|---:|---:|---:|---:|");
  for (const [type, g] of Object.entries(s.byGenerationType || {})) {
    if (!g.plans && !g.generated) continue;
    lines.push(`| ${type} | ${g.plans} | ${g.generated} | ${g.kept} | ${g.excluded} |`);
  }
  lines.push("");
  lines.push(`| Exclusion reason | Count |`);
  lines.push(`|---|---:|`);
  const reasons = Object.entries(s.byExcludedBy || {});
  for (const [k, v] of reasons.length ? reasons : [["(none)", 0]]) lines.push(`| ${k}（${EXCLUSION_LABELS[k] || k}） | ${v} |`);
  lines.push("");
  if (data.input) {
    lines.push("## 2. Input integrity");
    lines.push("");
    const c = data.input.counts || {};
    lines.push(`- documents ${c.documents} · chunks ${c.chunks} · knowledge points ${c.knowledgePoints} · groups ${c.groupsInput}（accepted ${c.groupsAccepted} / rejected ${c.groupsRejected}）· knowledge points without source chunk: ${c.nodesWithoutChunk}`);
    lines.push("");
  }
  lines.push("## 3. Prompt snapshots");
  lines.push("");
  const TITLES = {
    individual: "INDIVIDUAL_GENERATION_PROMPT",
    within_document_group: "WITHIN_DOCUMENT_GROUP_GENERATION_PROMPT",
    cross_document_group: "CROSS_DOCUMENT_GROUP_GENERATION_PROMPT",
    assessment: "INDIVIDUAL_ASSESSMENT_PROMPT",
  };
  for (const sample of data.prompts.samples || []) {
    const title = TITLES[sample.key] || sample.key;
    lines.push(`### ${title}${sample.groupId ? `（group ${sample.groupId}）` : sample.chunkKey ? `（${sample.chunkKey}）` : ""}`);
    lines.push("");
    lines.push(codeBlock(sample.prompt));
    lines.push("");
  }
  lines.push("### Prompt instantiation records");
  lines.push("");
  if ((data.prompts.instances || []).length) {
    lines.push("| Stage | Group / Chunk | prompt md5 | chars |");
    lines.push("|---|---|---|---:|");
    for (const it of data.prompts.instances) {
      lines.push(`| ${it.key} | ${it.groupId || it.chunkKey || "—"} | ${it.md5} | ${num(it.chars)} |`);
    }
  } else {
    lines.push("（无实例化记录；可能全部命中计划缓存）");
  }
  lines.push("");
  if ((data.contextFailures || []).length) {
    lines.push("## 4. Context build failures（未生成问题的计划）");
    lines.push("");
    lines.push("| Plan | Type | Status | Reason |");
    lines.push("|---|---|---|---|");
    for (const cf of data.contextFailures) lines.push(`| ${cf.planId} | ${cf.generationType} | ${cf.status} | ${String(cf.reason || "").replace(/\|/g, "\\|").slice(0, 160)} |`);
    lines.push("");
  }
  if ((data.planRecords || []).length) {
    lines.push("## 5. Plan records");
    lines.push("");
    lines.push("| Plan / Chunk / Group | Type | Status | Produced | Note |");
    lines.push("|---|---|---|---:|---|");
    for (const pr of data.planRecords) {
      const key = pr.planId || pr.groupId || pr.chunkKey || "—";
      const note = pr.error ? String(pr.error).slice(0, 120) : pr.missing && pr.missing.length ? `missing ${pr.missing.length}` : "";
      lines.push(`| ${key} | ${pr.generationType || "—"} | ${pr.status} | ${pr.produced ?? "—"} | ${note} |`);
    }
    lines.push("");
  }
  lines.push(`## ${data.contextFailures && data.contextFailures.length ? 6 : 4}. Questions and retention decisions`);
  lines.push("");
  for (const q of data.questions) {
    lines.push(`### ${q.id} [${q.generationType}] — ${q.excluded ? "❌ EXCLUDED" : "✔ KEPT"}`);
    lines.push("");
    lines.push(`- **Question**: ${q.question}`);
    lines.push(`- Plan: ${q.planId || "—"} · group: ${q.groupId || "—"} · targets: ${(q.knowledgeTargets || []).join(", ") || "—"}`);
    lines.push(`- Documents: ${(q.documentIds || []).join(", ") || "—"} · chunks: ${(q.chunkRefs || []).map((c) => c.chunkId).join(", ") || "—"}`);
    if (q.evidence && q.evidence.quote) lines.push(`- Evidence (auto): ${String(q.evidence.quote).slice(0, 160)}`);
    lines.push("- Decision chain:");
    q.decision.forEach((step, i) => lines.push(`  ${i + 1}. ${step.gate} → **${step.verdict}**${step.detail ? `：${step.detail}` : ""}`));
    lines.push("");
  }
  lines.push(`## Token usage`);
  lines.push("");
  if (data.summary.tokens) {
    const t = data.summary.tokens;
    lines.push(`- Total: ${num(t.calls)} calls · prompt ${num(t.promptTokens)} + completion ${num(t.completionTokens)} = ${num(t.totalTokens)} tokens`);
    lines.push("");
  } else {
    lines.push("（无 token 记录）");
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

function writeAuditFiles(paths, data) {
  fs.writeFileSync(paths.audit, auditMarkdown(data), "utf8");
  fs.writeFileSync(paths.auditJson, JSON.stringify(data, null, 2), "utf8");
}

module.exports = { buildAuditData, auditMarkdown, writeAuditFiles, decisionSteps, exclusionLabel, EXCLUSION_LABELS };
