"use strict";

/**
 * 精简问题状态文件：一行一个问题，只保留 q、chunk 编号与保留/剔除信息。
 * 重合剔除时标记是块内自查还是跨块自查，并标出与哪个问题重合（id + chunk + question）；
 * 不写 chunkContent/evidence/检查明细等。
 */
const fs = require("fs");

function reasonOf(r) {
  switch (r.excludedBy) {
    case "overlap":
      return (r.qOverlap && r.qOverlap.reason) || "";
    case "overlapGlobal":
      return (r.qOverlapGlobal && r.qOverlapGlobal.reason) || "";
    case "qCheck":
      return [r.qCheck && r.qCheck.reason, r.qCheck && r.qCheck.score != null ? `score=${r.qCheck.score}` : ""].filter(Boolean).join("；");
    case "format":
      return ((r.formatCheck && r.formatCheck.hits) || []).join("；");
    case "formatLlm":
      return [r.formatLlm && r.formatLlm.issue, r.formatLlm && r.formatLlm.reason].filter(Boolean).join("；");
    case "orphan":
      return "父问题不存在";
    case "manual":
      return "人工审阅拒绝";
    default:
      return "";
  }
}

function overlapWith(rows, r) {
  if (r.excludedBy === "overlap") {
    const dup = r.qOverlap && r.qOverlap.dupOf;
    const sameChunk = rows.filter((x) => x.chunkIndex === r.chunkIndex);
    const target = typeof dup === "number" ? sameChunk[dup - 1] : rows.find((x) => x.id === dup);
    return target ? { id: target.id, chunk: target.chunkIndex, question: target.question } : { id: null, chunk: null, question: null };
  }
  if (r.excludedBy === "overlapGlobal") {
    const dup = r.qOverlapGlobal && r.qOverlapGlobal.dupOf;
    if (!dup) return null;
    const target = rows.find((x) => x.id === dup) || rows.find((x) => x.qOverlapGlobal && x.qOverlapGlobal.dupOf === dup && x.id !== r.id);
    return target ? { id: target.id, chunk: target.chunkIndex, question: target.question } : { id: String(dup), chunk: null, question: null };
  }
  return null;
}

/** 生成精简状态行（按传入顺序，含全部问题） */
function buildStatusRows(rows) {
  return (rows || []).map((r) => {
    const out = {
      id: r.id,
      chunk: r.chunkIndex,
      question: r.question,
      keep: !r.excluded,
      excludedBy: r.excludedBy || null,
      reason: reasonOf(r) || null,
    };
    if (r.excludedBy === "overlap" || r.excludedBy === "overlapGlobal") {
      out.overlapWith = overlapWith(rows, r);
    }
    return out;
  });
}

function mdCell(s) {
  return String(s == null ? "" : s).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function overlapText(o) {
  if (!o) return "—";
  if (o.id != null && o.question) return `${o.id}${o.chunk != null ? `（chunk ${o.chunk}）` : ""}：${o.question}`;
  if (o.id != null) return String(o.id);
  return "（未解析）";
}

function sourceLabel(key) {
  if (key === "overlap") return "块内自查";
  if (key === "overlapGlobal") return "跨块自查";
  if (key === "manual") return "人工审阅";
  return key || "—";
}

/** 生成 Markdown 表格：仅 ID / Chunk / 问题 / 保留或舍弃 / 剔除来源 / 说明 / 重合对象 */
function statusMarkdown(rows, tokens = null) {
  const list = buildStatusRows(rows);
  const lines = [
    "| ID | Chunk | 问题 | 状态 | 剔除来源 | 说明 | 与哪个问题重合 |",
    "|---|---:|---|---|---|---|---|",
  ];
  for (const r of list) {
    lines.push(
      `| ${mdCell(r.id)} | ${r.chunk != null ? r.chunk : "—"} | ${mdCell(r.question)} | ${r.keep ? "保留" : "舍弃"} | ${mdCell(sourceLabel(r.excludedBy))} | ${mdCell(r.reason || "—")} | ${mdCell(overlapText(r.overlapWith))} |`
    );
  }
  if (tokens) {
    const n = (v) => Number(v || 0).toLocaleString("en-US");
    lines.push("");
    lines.push(`- Token 消耗 / usage: ${n(tokens.calls)} calls · prompt ${n(tokens.promptTokens)} + completion ${n(tokens.completionTokens)} = **${n(tokens.totalTokens)} tokens**${tokens.missingUsage ? `（${tokens.missingUsage} 次无 usage）` : ""}`);
  }
  return lines.join("\n") + "\n";
}

function writeStatusFile(file, rows, tokens = null) {
  const list = buildStatusRows(rows);
  fs.writeFileSync(file, statusMarkdown(rows, tokens), "utf8");
  return list.length;
}

module.exports = { buildStatusRows, statusMarkdown, writeStatusFile, reasonOf, overlapWith };
