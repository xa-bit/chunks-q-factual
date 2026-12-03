"use strict";

/**
 * 自查修正（self-check correction）辅助：
 * - collectCorrectionBlocks：从最终问题行中找出被“格式自查”（规则 / LLM）拒绝的
 *   chunk+GA 组合，供流水线按整块重跑；
 * - correctionMarkdown：生成人工可读的自查修正报告。
 *
 * 说明：只修正 format / formatLlm 两类拒绝；Q 检查、重合度等其他拒绝只统计，不参与重跑。
 */

const { fenceFor } = require("./review");

const EXCLUSION_LABELS = {
  format: "格式（规则）",
  formatLlm: "格式（LLM）",
  overlap: "块内重合度",
  overlapGlobal: "跨块重合度",
  qCheck: "Q 检查",
  orphan: "孤儿追问",
};

function exclusionLabel(key) {
  return EXCLUSION_LABELS[key] || key || "未知";
}

/** 统计一组问题行的 byExcluded */
function countByExcluded(rows) {
  const out = {};
  for (const r of rows || []) {
    if (!r.excluded) continue;
    const k = r.excludedBy || "unknown";
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function summarizeRows(rows) {
  const list = rows || [];
  return {
    generated: list.length,
    kept: list.filter((r) => !r.excluded).length,
    excluded: list.filter((r) => r.excluded).length,
    byExcluded: countByExcluded(list),
    selfCheckRejected: list.filter((r) => (r.formatCheck && r.formatCheck.ok === false) || (r.formatLlm && r.formatLlm.keep === false)).length,
  };
}

/**
 * 返回需要整块重跑的 chunk+GA 组合：
 * {chunkIndex, gaPair, total, firstRound, rejected, reasons:{format,formatLlm}, rejectedQuestions}
 */
function collectCorrectionBlocks(rows) {
  const list = rows || [];
  const map = new Map();
  const keyOf = (r) => `${r.chunkIndex}\u0000${r.gaPair || "general"}`;
  for (const r of list) {
    const failedFormat = r.formatCheck && r.formatCheck.ok === false;
    const failedLlm = r.formatLlm && r.formatLlm.keep === false;
    if (!failedFormat && !failedLlm) continue;
    const key = keyOf(r);
    if (!map.has(key)) {
      map.set(key, {
        chunkIndex: r.chunkIndex,
        gaPair: r.gaPair || "general",
        total: 0,
        firstRound: 0,
        rejected: 0,
        reasons: { format: 0, formatLlm: 0 },
        rejectedQuestions: [],
      });
    }
    const b = map.get(key);
    b.rejected++;
    if (failedFormat) b.reasons.format++;
    if (failedLlm) b.reasons.formatLlm++;
    b.rejectedQuestions.push({
      id: r.id,
      question: r.question,
      excludedBy: r.excludedBy || (failedFormat ? "format" : "formatLlm"),
      formatHits: (r.formatCheck && r.formatCheck.hits) || [],
      formatLlmIssue: (r.formatLlm && r.formatLlm.issue) || "",
      formatLlmReason: (r.formatLlm && r.formatLlm.reason) || "",
    });
  }
  for (const r of list) {
    const b = map.get(keyOf(r));
    if (!b) continue;
    b.total++;
    if ((r.turn || 1) === 1) b.firstRound++;
  }
  return [...map.values()].sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0) || a.gaPair.localeCompare(b.gaPair));
}

function escCell(s) {
  return String(s ?? "").replace(/\|/g, "\\|").replace(/\n+/g, " ").slice(0, 240);
}

function reportStats(title, s) {
  const lines = [`### ${title}`, "", `- 问题总数：${s.generated} · 保留 ${s.kept} · 剔除 ${s.excluded} · 自查拒绝 ${s.selfCheckRejected}`, ""];
  const entries = Object.entries(s.byExcluded || {});
  if (entries.length) {
    lines.push("| 剔除来源 | 数量 |");
    lines.push("|---|---:|");
    for (const [k, v] of entries) lines.push(`| ${k}（${exclusionLabel(k)}） | ${v} |`);
  } else {
    lines.push("（没有剔除问题）");
  }
  lines.push("");
  return lines;
}

/**
 * 自查修正报告 Markdown。
 * @param {Object} d
 * @param {string} d.stem
 * @param {string} d.createdAt
 * @param {Object} d.before summarizeRows 结果
 * @param {Object} d.after summarizeRows 结果
 * @param {Array} d.blocks 每个 chunk+GA 的重跑结果
 * @param {string} d.generationModel
 * @param {string} d.judgeModel
 * @param {string} d.generationPromptMd5
 * @param {string} d.formatPromptMd5
 * @param {string} d.formatPrompt
 * @param {boolean} d.enabled
 */
function correctionMarkdown(d) {
  const lines = [];
  lines.push(`# chunks-q 自查修正报告 / Self-Check Correction Report: ${d.stem}`);
  lines.push("");
  lines.push(`- 生成时间 / created: ${d.createdAt}`);
  lines.push(`- 状态 / status: ${d.enabled ? "enabled" : "disabled（本次未执行修正）"}`);
  lines.push(`- 生成模型 / generation model: ${d.generationModel || "—"}`);
  lines.push(`- 自查/复核模型 / judge model: ${d.judgeModel || "—"}`);
  lines.push(`- 问题生成提示词 md5: ${d.generationPromptMd5 || "—"}`);
  lines.push(`- 自查提示词 md5: ${d.formatPromptMd5 || "—"}`);
  const corrCalls = (d.blocks || []).reduce((n, b) => n + (b.tokens?.calls || 0), 0);
  const corrPrompt = (d.blocks || []).reduce((n, b) => n + (b.tokens?.promptTokens || 0), 0);
  const corrCompletion = (d.blocks || []).reduce((n, b) => n + (b.tokens?.completionTokens || 0), 0);
  const corrTotal = (d.blocks || []).reduce((n, b) => n + (b.tokens?.totalTokens || 0), 0);
  if (corrCalls || corrTotal) {
    lines.push(`- Token 消耗 / usage（本次重跑）: ${corrCalls} calls · prompt ${corrPrompt.toLocaleString("en-US")} + completion ${corrCompletion.toLocaleString("en-US")} = **${corrTotal.toLocaleString("en-US")} tokens**`);
  }
  lines.push("");
  if (d.precheck) {
    lines.push("### 0. 本次预检 / Precheck");
    lines.push("");
    lines.push(`- 规则式格式拒绝：${d.precheck.ruleRejected} 问`);
    if (d.precheck.llmChecked) {
      lines.push(`- LLM 格式预检：已查 ${d.precheck.llmChecked} 问，拒绝 ${d.precheck.llmFlagged} 问`);
    } else {
      lines.push(`- LLM 格式预检：未执行${d.precheck.llmError ? `（${d.precheck.llmError}）` : ""}`);
    }
    if (d.precheck.llmError && d.precheck.llmChecked) lines.push(`- LLM 预检错误：${d.precheck.llmError}`);
    lines.push("");
  }
  lines.push("> 修正范围：仅 format（规则）与 formatLlm（LLM 格式自查）拒绝的问题。Q 检查 / 重合度等其他剔除只统计，不重跑。");
  lines.push("> 重跑粒度：同一 chunk + GA pair 的整块首轮问题；该块该 GA 的旧问题（含旧追问）整体替换。重跑后只再自查一次，不继续修正。");
  lines.push("");
  lines.push(...reportStats("1. 修正前 / Before correction", d.before));
  lines.push("## 2. 被自查拒绝的 chunk + GA");
  lines.push("");
  if (!d.blocks.length) {
    lines.push("本次没有被格式自查拒绝的问题，无需重跑。");
    lines.push("");
  } else {
    lines.push("| Chunk | GA | 该块问题数 | 其中首轮 | 自查拒绝 | 规则格式 | LLM 格式 |");
    lines.push("|---|---|---:|---:|---:|---:|---:|");
    for (const b of d.blocks) {
      lines.push(`| ${b.chunkIndex} | ${escCell(b.gaPair)} | ${b.total} | ${b.firstRound} | ${b.rejected} | ${b.reasons.format} | ${b.reasons.formatLlm} |`);
    }
    lines.push("");
  }
  lines.push("## 3. 整块重跑与复核结果");
  lines.push("");
  if (!d.blocks.length) {
    lines.push("（无重跑）");
    lines.push("");
  } else {
    lines.push("| Chunk | GA | 状态 | 旧问题 | 重跑目标 | 新问题 | 新保留 | 新剔除 | tokens | 说明 |");
    lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---|");
    for (const b of d.blocks) {
      const tok = b.tokens && b.tokens.totalTokens != null ? b.tokens.totalTokens : "—";
      lines.push(`| ${b.chunkIndex} | ${escCell(b.gaPair)} | ${b.status} | ${b.oldTotal} | ${b.want} | ${b.newTotal} | ${b.newKept} | ${b.newExcluded} | ${tok} | ${escCell(b.error || b.note || "")} |`);
    }
    lines.push("");
  }
  const failed = d.blocks.filter((b) => b.newFailures && b.newFailures.length);
  if (failed.length) {
    lines.push("### 3.1 重跑后仍然未通过自查的问题");
    lines.push("");
    for (const b of failed) {
      lines.push(`- Chunk ${b.chunkIndex} · ${b.gaPair}：`);
      for (const f of b.newFailures) {
        lines.push(`  - ${f.excludedBy === "formatLlm" ? "格式（LLM）" : "格式（规则）"}：${f.question}${f.reason ? `（${f.reason}）` : ""}`);
      }
    }
    lines.push("");
  }
  lines.push(...reportStats("4. 修正后 / After correction", d.after));
  lines.push("## 5. 本次自查提示词 / Format-check prompt");
  lines.push("");
  lines.push(`md5 ${d.formatPromptMd5 || "—"}`);
  lines.push("");
  const fence = fenceFor(d.formatPrompt || "");
  lines.push(fence + "text");
  lines.push(d.formatPrompt || "");
  lines.push(fence);
  lines.push("");
  lines.push("## 6. 说明");
  lines.push("");
  lines.push("- 重跑使用当前设置中的问题生成提示词与 primary 模型；自查使用与 Q 检查相同的 judge 模型。");
  lines.push("- 重跑后只再做一次格式自查；失败项标记为剔除（format / formatLlm），保留在 `-q-all.jsonl`，不写入 `-q.jsonl`。");
  lines.push("- 重跑失败或没有产出新问题时，保留原块，并在上表标注。");
  lines.push("- 该块该 GA 的旧追问随整块替换移除，不重新生成追问。");
  lines.push("");
  return lines.join("\n") + "\n";
}

module.exports = {
  collectCorrectionBlocks,
  correctionMarkdown,
  summarizeRows,
  countByExcluded,
  exclusionLabel,
};
