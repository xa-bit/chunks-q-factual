"use strict";

/**
 * 上游输入字段归一化小工具：
 * - pick(obj, aliases)：按别名顺序取第一个非空字段（兼容上游字段拼写/嵌套未定稿）。
 * - pickList(obj, aliases)：取数组字段（容忍单项对象/字符串）。
 * - 任何未被识别的字段都通过 keepRaw 保留原始记录，供审计与上游契约确认后回补。
 */

function pick(obj, aliases, fallback = undefined) {
  if (!obj || typeof obj !== "object") return fallback;
  for (const a of aliases) {
    const v = obj[a];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return fallback;
}

function pickList(obj, aliases) {
  const v = pick(obj, aliases);
  if (v === undefined || v === null) return [];
  if (Array.isArray(v)) return v;
  return [v];
}

function asString(v) {
  return String(v == null ? "" : v).trim();
}

/** 证据条目归一化：容忍 string / {quote|text|evidence} 两种形态，保留原文。 */
function normalizeEvidenceList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (item == null) continue;
    if (typeof item === "string") {
      const t = item.trim();
      if (t) out.push({ quote: t, raw: item });
      continue;
    }
    if (typeof item === "object") {
      const quote = asString(pick(item, ["quote", "text", "evidence", "quotation", "content"]));
      if (quote) out.push({ quote, raw: item });
      else out.push({ quote: "", raw: item }); // 结构未知也保留，不静默丢弃
    }
  }
  return out;
}

function asStringList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const t = asString(typeof item === "object" && item ? pick(item, ["name", "value", "text", "id"]) : item);
    if (t) out.push(t);
  }
  return out;
}

module.exports = { pick, pickList, asString, asStringList, normalizeEvidenceList };
